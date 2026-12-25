import { channelManager } from './ChannelManager'
import { Channel } from "amqplib/callback_api"
import {Options} from "amqplib";
import { AMQPEventEmitter } from './EventEmitter'
import { durableQueueOptions } from './queueOptions'
const EXCHANGE_PREFIX = "nimbus:event:";
const EXCHANGE_ALL_EVENTS = "nimbus:events";
const EXCHANGE_EVENTS_BY_USER = "nimbus:eventsByUser";
const QUEUE_PREFIX = "nimbus:listener:";

const QUEUE_OPTIONS =  {
  durable: false,
  autoDelete: true,
  exclusive: true
};
const QUEUE_RUNTIME_OPTIONS =  {
  durable: false,
  autoDelete: true
};

const EXCHANGE_OPTIONS = { durable: true, autoDelete: false };

import util = require("util");

var debug = util.debuglog("amqptools");

export interface EventListenerConstructorOptions {
  exchange?: string;
  runtime?: string;
  topic?: string;
  userId?: string;
  persistent?: boolean;
  autoAck?: boolean;
  prefetchCount?: number;
}

export interface MessageExtra {
  ack?: () => void
}

export interface ListenerFunc {
  (message: any, extra: MessageExtra): void | Promise<any>
}

export class EventListener {
  exchange: string;
  topic: string;
  queue: string = '';
  userId: string;
  // listener queue wont be removed after client disconnects(durable + no auto-delete)
  persistent: boolean = false;
  // auto-ack event message
  autoAck: boolean = true;
  prefetchCount: number;
  private listener: ListenerFunc | null = null;
  private queueOptions: Options.AssertQueue;
  private consumerTag: string = '';
  private attaching = false;
  private eventEmitter: AMQPEventEmitter;

  constructor(options: EventListenerConstructorOptions, eventEmitter: AMQPEventEmitter) {
    this.exchange = options.exchange || '';
    this.topic = options.topic || '';
    this.userId = options.userId || '';
    this.queueOptions = QUEUE_OPTIONS;
    this.prefetchCount = options.prefetchCount || 1
    if (!eventEmitter) {
      throw new Error('eventEmitter is required for EventListener')
    }
    this.eventEmitter = eventEmitter
    if(typeof options.persistent !== 'undefined') {
      this.persistent = options.persistent;
    }
    if(typeof options.autoAck !== 'undefined') {
      this.autoAck = options.autoAck;
    }
    if (options.runtime) {
      this.queue = QUEUE_PREFIX + options.runtime +
        (this.exchange ? ':' + this.exchange : '') +
        (this.topic ? ':' + this.topic : '');
      this.queueOptions = QUEUE_RUNTIME_OPTIONS;
      if(this.persistent) {
        this.queueOptions = durableQueueOptions(this.queue);
      }
    }

    channelManager.on("reconnect", this.onReconnect);
    channelManager.on("finalize", this.onFinalize);
  }

  onReconnect = () => {
    // a consume that started during the outage waits for the new channel, a second one would attach the listener two times
    if (this.attaching) return;
    debug("Trying to re establish consuming on event queue %s", this.queueName);
    this.consume().catch((err) => {
      // the connection dropped again, the next "reconnect" event attaches the listener
      if (!channelManager.channel) {
        console.error("amqptools: failed to attach to queue %s", this.queueName, err);
        return;
      }
      throw err;
    });
  }

  onFinalize = () => {
    debug("Cancel consuming queue %s because of the finalization process", this.queueName);
    this.cancel();
  }

  get fullExchangeName(): string {
    if (this.userId) {
      return EXCHANGE_EVENTS_BY_USER;
    }
    return this.exchange ? EXCHANGE_PREFIX + this.exchange : EXCHANGE_ALL_EVENTS;
  }

  get queueName(): string {
    return this.queue;
  }

  get routeKey(): string {
    if (!this.topic && !this.exchange && !this.userId) return '#';
    return [this.exchange, this.topic]
      .map(str => (str  ? str : '*'))
      .join('.')
      .concat(this.userId ? '.' + this.userId : '');
  }

  set queueName(val: string) {
    this.queue = val;
  }

  private assertExchange() {
    return channelManager.getChannel().then((channel) => {
      return new Promise((resolve, reject) => {
        debug("EventListener, Asserting topic exchange %s with options %j", this.fullExchangeName, EXCHANGE_OPTIONS);
        channel.assertExchange(this.fullExchangeName, "topic", EXCHANGE_OPTIONS,
          (err) => {
            if (err) {
              debug("EventListener, Exchange %s assertion failed: %s", this.fullExchangeName, err.message);
            } else {
              debug("EventListener, Exchange %s asserted", this.fullExchangeName);
            }

            err ? reject(err) : resolve(channel)
          });
      })
    })
  }

  private assertQueue() {
    return channelManager.getChannel().then((channel) => {
      return new Promise((resolve, reject) => {
        channel.assertQueue(this.queueName, this.queueOptions, (err, ok) => {
          if (err) return reject(err);
          this.queueName = ok.queue;
          resolve(channel);
        });
      })
    })
  }

  private bindQueue() {
    return channelManager.getChannel().then((channel) => {
      return new Promise<Channel>((resolve, reject) => {
        channel.bindQueue(this.queueName, this.fullExchangeName, this.routeKey, {},
          (err) => err ? reject(err) : resolve(channel));
      })
    })
  }

  private ack(msg, channel: Channel) {
    return channelManager.getChannel().then((currentChannel) => {
      // a delivery tag is valid only on the channel that delivered the message, the broker closes any other channel;
      // after a reconnect the broker delivers the message again
      if (currentChannel !== channel) {
        debug("Skip ack on queue %s, the message came from a closed channel", this.queueName);
        return;
      }
      channel.ack(msg);
    });
  }

  private onMessageReceived = (msg, channel: Channel) => {
    // the broker delivers a null "message" as a consumer cancellation notification
    // (e.g. the queue was deleted, or a quorum queue leader failed over) — it is not
    // an actual message, so there is nothing to parse or ack
    if (!msg) {
      debug("Consumer on queue %s was cancelled by the broker", this.queueName);
      return;
    }
    var message = JSON.parse(msg.content.toString());
    var extra: MessageExtra = {};
    if(this.autoAck) {
      this.ack(msg, channel);
    }
    else {
      extra.ack = () => {
        this.ack(msg, channel);
      };
    }
    if (this.listener) {
      this.listener(message, extra);
    } else {
      console.error("Listener is not set for event listener on queue " + this.queueName);
    }
  }

  private consume() {
    this.attaching = true;
    return this.attach().finally(() => {
      this.attaching = false;
    });
  }

  private attach() {
    return this.assertExchange()
      .then(() => this.assertQueue())
      .then(() => this.bindQueue())
      .then((channel) => {
        channel.prefetch(this.prefetchCount)
        return new Promise<void>((resolve, reject) => {
          channel.consume(this.queueName, (msg) => this.onMessageReceived(msg, channel), undefined, (err, ok) => {
            if(err) {
              console.error("Fail to consume on queue " + this.queueName, err)
              return reject(err)
            }
            this.consumerTag = ok.consumerTag;
            resolve();
          });
        });
      });
  }

  listen(listener: (message, extra?) => void) {
    if(this.listener) {
      throw new Error("Listener is already set");
    }
    this.listener = listener;
    return this.consume();
  }

  cancel() {
    channelManager.getChannel().then((channel) => {
      if (this.consumerTag) {
        debug('Canelling consuming on queue %s with consumerTag', this.queueName, this.consumerTag);
        channel.cancel(this.consumerTag);
      } else {
        debug('Consumer tag is not set, cannot cancel consuming on queue %s', this.queueName);
      }
      channelManager.removeListener("reconnect", this.onReconnect);
      channelManager.removeListener("finalize", this.onFinalize);
    })
  }
}