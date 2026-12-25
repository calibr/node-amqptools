import { channelManager } from './ChannelManager'
import { TaskManager } from "./TaskManager"
import { durableQueueOptions } from "./queueOptions"
import { Channel } from "amqplib/callback_api"

import uuid = require("node-uuid")
import util = require("util")

const EXCHANGE_PREFIX = "nimbus:jobs:";
const EXCHANGE_OPTIONS = {durable: true, autoDelete: false};

const JOB_QUEUE_PREFIX = "nimbus:jobs:queue:";

const debug = util.debuglog("amqptools");

// sometimes asserting exchange/queue takes a lot of time
// exchanges are durable and survive broker restart we don't have to create them every time we submit a message
const ASSERTED_EXCHANGES_CACHE = {}
const ASSERTED_QUEUES_CACHE = {}
const BOUND_QUEUE_CACHE = {}

export interface TaskParams {
  title: string,
  data: any
}

export interface TaskConsumeOptions {
  prefetchCount?: number,
  nackRedelivered?: boolean
}

export class Task {
  uuid:string;
  type:string;
  params:TaskParams;
  taskCallback: any;
  opts: TaskConsumeOptions;
  static taskManager:TaskManager;
  private consumerTag: string
  private attaching = false

  constructor(type:string, params?:TaskParams) {
    this.uuid = uuid.v4();
    this.type = type;
    this.params = params;
  }

  onReconnect = () => {
    // a consume that started during the outage waits for the new channel, a second one would attach the task two times
    if(this.taskCallback && !this.attaching) {
      debug("Trying to re establish consuming on task queue %s", this.queueName);
      this.consume().catch((err) => {
        // the connection dropped again, the next "reconnect" event attaches the task
        if (!channelManager.channel) {
          console.error("amqptools: failed to attach to queue %s", this.queueName, err);
          return;
        }
        throw err;
      });
    }
  }

  onFinalize = () => {
    if(this.taskCallback) {
      debug("Cancel consuming on task queue %s because of the finalization process", this.queueName);
      this.cancel();
    }
  }

  get exchangeName() {
    return EXCHANGE_PREFIX + Task.taskManager.service;
  }

  get queueName() {
    return JOB_QUEUE_PREFIX + this.type;
  }

  /* deprecated, use submit instead */
  start(cb?) {
    return this.submit(cb)
  }

  submit(cb?) {
    if (!this.params) return Promise.resolve();

    const promise = channelManager.getChannel()
      .then(() => {
        debug('Task', this.uuid, 'got channel')
        return this.assertExchange()
      })
      .then(() => {
        debug('Task', this.uuid, 'exchange asserted')
        return this.assertQueue()
      })
      .then(() => {
        debug('Task', this.uuid, 'queue asserted')
        return this.bindQueue()
      })
      .then((channel: any) => {
        debug('Task', this.uuid, 'queue bound')
        let params = JSON.parse(JSON.stringify(this.params));
        params['uuid'] = this.uuid;
        var eventData = new Buffer(JSON.stringify(params));

        channel.publish(this.exchangeName, this.type, eventData);
        if (cb) cb();
        debug(
          'Task %s published to exchange %s with routing key %s, data: %j',
          this.uuid, this.exchangeName, this.type, params
        );
      });

    // see Event.sendBuffer: callers often drop the promise, the ones that await it still get the error
    promise.catch((err) => {
      console.error("amqptools: failed to submit task %s %s", this.type, this.uuid, err);
    });

    return promise;
  }

  private assertExchange() {
    const cacheKey = JSON.stringify({
      name: this.exchangeName,
      options: EXCHANGE_OPTIONS
    })
    return channelManager.getChannel().then((channel) => {
      if (ASSERTED_EXCHANGES_CACHE[cacheKey]) {
        return channel
      }
      return new Promise((resolve, reject) => {
        debug('Task', this.uuid, 'asserting exchange', this.exchangeName)
        channel.assertExchange(this.exchangeName, 'direct', EXCHANGE_OPTIONS, (err) => {
          if (err) {
            return reject(err)
          }
          ASSERTED_EXCHANGES_CACHE[cacheKey] = true
          resolve(channel);
        })
      });
    })
  }

  private assertQueue() {
    const queueOptions = durableQueueOptions(this.queueName)
    const cacheKey = JSON.stringify({
      name: this.queueName,
      options: queueOptions
    })
    return channelManager.getChannel().then((channel) => {
      if (ASSERTED_QUEUES_CACHE[cacheKey]) {
        return channel
      }
      return new Promise<Channel>((resolve, reject) => {
        debug('Task', this.uuid, 'asserting queue', this.queueName)
        channel.assertQueue(this.queueName, queueOptions, (err) => {
          if (err) return reject(err);
          ASSERTED_QUEUES_CACHE[cacheKey] = true
          resolve(channel);
        })
      })
    })
  }

  private bindQueue() {
    const cacheKey = this.queueName + '_' + this.exchangeName + '_' + this.type

    return channelManager.getChannel().then((channel) => {
      debug('submit', this.uuid, 'got channel for binding')
      if (BOUND_QUEUE_CACHE[cacheKey]) {
        debug('submit', this.uuid, 'no need for binding queue')
        return channel
      }
      debug('submit', this.uuid, 'binding queue')
      return new Promise((resolve, reject) => {
        debug('Task', this.uuid, 'binding queue', this.queueName, 'to exchange', this.exchangeName, 'with routing key', this.type)
        channel.bindQueue(this.queueName, this.exchangeName, this.type, {}, (err) => {
          if (err) {
            return reject(err)
          }
          BOUND_QUEUE_CACHE[cacheKey] = true
          resolve(channel)
        });
      })
    });
  }

  purgeQueue() {
    return channelManager.getChannel().then((channel) => {
      return new Promise((resolve, reject) => {
        channel.checkQueue(this.queueName, (err, ok) => {
          if (err) return resolve(null);
          if (ok) {
            return channel.purgeQueue(this.queueName, (err, reply) => {
              if (err) return reject(err);
              resolve(reply)
            })
          }
          resolve(null);
        })
      });
    });
  }

  consume() {
    this.attaching = true;
    return this.attach().finally(() => {
      this.attaching = false;
    });
  }

  private attach() {
    return channelManager.getChannel()
      .then(() => this.assertQueue())
      .then((channel) => {
        channel.prefetch(this.opts.prefetchCount);
        debug("Attaching task listener for %s, prefetch=%d", this.type, this.opts.prefetchCount);
        return new Promise<void>((resolve, reject) => {
          channel.consume(this.queueName, (msg) => {
            if (!msg) {
              // null message happens when the consumer is cancelled
              return;
            }
            try {
              var taskData = JSON.parse(msg.content.toString());
              if (msg.properties && msg.properties.headers) {
                taskData._headers = msg.properties.headers
              }
              if (this.opts.nackRedelivered) {
                if (msg.fields && msg.fields.redelivered) {
                  debug("NACK redelivered message to submit it to the dead letter queue")
                  return channel.nack(msg, false, false)
                }
              }
              Task.taskManager.onStartProcesTask(taskData)
              this.taskCallback(taskData, errRes => {
                Task.taskManager.onEndProcessTask(taskData, errRes)
                if (errRes) {
                  debug("Task failed: " + errRes.message)
                }
                // see EventListener.ack: only the channel that delivered the task can ack it,
                // after a reconnect the broker delivers the task again
                if (channelManager.channel !== channel) {
                  debug("Skip ack for queue %s, the task came from a closed channel", this.queueName)
                  return
                }
                if (errRes && errRes.nack) {
                  debug("NACK task for queue" + this.queueName)
                  // dead letter the message
                  channel.nack(msg, false, false)
                } else {
                  channel.ack(msg)
                }
              })
            } catch (err) {
              Task.taskManager.onEndProcessTask(taskData, err)
              console.error('Malformed message', msg.content.toString(), err)
              channel.ack(msg)
            }
          }, {noAck: false}, (err, ok) => {
            if (err) {
              return reject(err)
            }
            this.consumerTag = ok.consumerTag
            resolve()
          });
        })
      });
  }

  cancel() {
    channelManager.getChannel().then((channel) => {
      channel.cancel(this.consumerTag);
      channelManager.removeListener("reconnect", this.onReconnect);
      channelManager.removeListener("finalize", this.onFinalize);
    })
  }

  processTask(opts: TaskConsumeOptions | (() => any), taskCallback?: (() => any)) {
    if(this.taskCallback) {
      throw new Error("Task callback already set");
    }
    if(typeof opts === "function") {
      taskCallback = opts;
      opts = {};
    }
    this.taskCallback = taskCallback;
    // only consumers need these; subscribing every published task kept it in memory forever
    channelManager.on("reconnect", this.onReconnect);
    channelManager.on("finalize", this.onFinalize);
    opts = opts || {};
    opts.prefetchCount = opts.prefetchCount || 1;
    this.opts = opts;
    return this.consume();
  }
}
