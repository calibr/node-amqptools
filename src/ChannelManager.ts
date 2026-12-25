import { Channel, Connection, connect as amqpConnect } from "amqplib/callback_api";
import { EventEmitter } from "events";
import util = require('util');

const MAX_LISTENERS = 10000;

var debug_connect = util.debuglog("amqptools:connect");

let channelConnectionLastId = 0


/**
 * @emits finalize when the rabbitmq connection is going to be closed and all the listeners should gracefully stop consuming
 * @emits error when a fatal error occured with the rabbitmq connection
 */
export class ChannelManager extends EventEmitter {
  connectionURI: string;
  channel: Channel;
  channelPromise: Promise<Channel>;
  connection: Connection;
  maxReconnectionAttempts = 100;
  randomReconnectionInterval = true;

  eventListeners: Event

  private connectCallbacks: ((err: Error, channel: Channel) => void)[] = [];
  private connectInProgress: boolean;
  private reconnecting = false;

  constructor() {
    super();
    this.setMaxListeners(MAX_LISTENERS);
  }

  setMaxReconnectionAttempts(maxReconnectionAttempts: number) {
    debug_connect("set max reconnection attempts to %d", maxReconnectionAttempts);
    this.maxReconnectionAttempts = maxReconnectionAttempts;
  }

  onConnectionClose = (error) => {
    debug_connect("amqp connection has been closed");
    this.channel = null;
    this.connection = null;
    this.channelPromise = null;
    if (this.reconnecting) {
      // a new connection closed before its channel was ready, the running loop does the next attempt
      return;
    }
    this.reconnecting = true;
    var reconnections = -1;
    var tryReconnect = () => {
      debug_connect("Reconnection attempt %d of %d...", reconnections, this.maxReconnectionAttempts);
      this.openConnection((err) => {
        reconnections++;
        if (!err) {
          this.reconnecting = false;
          this.emit("reconnect");
          return debug_connect("Connection has been restored");
        }
        if (reconnections >= this.maxReconnectionAttempts) {
          debug_connect("Reconnections max attempts reached %d", this.maxReconnectionAttempts);
          this.reconnecting = false;
          this.answerConnectCallbacks(err, null);
          throw new Error("Fail to establish a connection with rabbitmq");
        }
        var timeout = this.randomReconnectionInterval ? Math.floor(Math.random()*(10-1)) + 1 : 1;
        debug_connect("Next reconnect in %d seconds", timeout);
        setTimeout(tryReconnect, timeout * 1000);
      });
    };
    tryReconnect();
  }

  connect(cb) {
    debug_connect("Connecting to the rabbitmq server")
    if (this.channel) {
      return cb(null, this.channel);
    }

    this.connectCallbacks.push(cb);
    // while the reconnect loop runs, callers wait for its result: a short broker outage delays them, it does not fail them
    if (this.connectInProgress || this.reconnecting) return;
    this.openConnection();
  }

  private openConnection(onAttemptEnd?: (err: Error) => void) {
    this.connectInProgress = true;
    const respond = (err, channel) => {
      this.connectInProgress = false;
      if (err) {
        debug_connect("Fail to connect...", err);
      }
      else {
        debug_connect("Connected");
      }
      if (onAttemptEnd) onAttemptEnd(err);
      if (err && this.reconnecting) return;
      this.answerConnectCallbacks(err, channel);
    };

    amqpConnect(this.connectionURI, (err, connection) => {
      if (err) {
        return respond(err, null);
      }
      this.connection = connection;
      this.connection.on("close", this.onConnectionClose);
      this.connection.on("error", err => {
        console.error("Received an error with connection to rabbitmq", err)
        this.emit('error', err)
      });
      this.connection.createChannel((err, channel) => {
        if (err) {
          return respond(err, null);
        }
        this.channel = channel;

        this.channel.on('error', err => {
          debug_connect("Got error on channel: ", err.message, " trying to reconnect")
          this.reconnect()
        });

        respond(null, this.channel)
      });
    });
  }

  private answerConnectCallbacks(err, channel) {
    const callbacks = this.connectCallbacks;
    this.connectCallbacks = [];
    callbacks.forEach((extraCb) => {
      if (!extraCb) return;
      extraCb(err, channel);
    });
  }

  getChannel(): Promise<Channel> {
    return new Promise<Channel>((resolve, reject) => {
      if (this.channel) {
        return resolve(this.channel);
      }

      const connId = ++channelConnectionLastId
      debug_connect('Connecting to rabbitmq ' + connId)
      this.connect((err, channel) => {
        if (err) return reject(err);
        channel._amqpToolsId = connId
        debug_connect('Connected to rabbitmq ' + connId)
        resolve(channel);
      })
    });
  }

  setConnectionURI(uri) {
    this.connectionURI = uri;
  }

  disconnect(cb: () => any)
  disconnect(final: boolean | (() => any), cb?: () => any) {
    if (typeof final === 'function') {
      cb = final
      final = false
    }
    debug_connect("Disconnecting from the rabbitmq server")
    if (!this.connection) {
      return cb();
    }
    this.connection.removeListener("close", this.onConnectionClose);
    this.connection.close(() => {
      this.connection = null;
      this.channel = null;
      this.channelPromise = null;

      cb();
    });
  }

  finalize() {
    debug_connect("Finalizing ChannelManager, emitting finalize event")
    this.emit("finalize");
  }

  reconnect(cb?) {
    debug_connect('reconnecting')
    this.disconnect(() => {
      this.connect(cb);
    });
  }
}

export var channelManager = new ChannelManager();