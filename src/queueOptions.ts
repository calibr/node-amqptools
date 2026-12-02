import { Options, Replies } from "amqplib"
import { Channel } from "amqplib/callback_api"
import { channelManager } from "./ChannelManager"

function isClassicQueue(queueName: string): boolean {
  if (process.env.AMQPTOOLS_USE_CLASSIC_QUEUES) {
    return true
  }
  const pattern = process.env.AMQPTOOLS_CLASSIC_QUEUES_REGEXP
  return !!pattern && new RegExp(pattern).test(queueName)
}

/**
 * Options of a named durable queue (task queues and persistent listener queues).
 * Such a queue is a quorum queue by default.
 * It stays classic when AMQPTOOLS_USE_CLASSIC_QUEUES is set, or when its full name
 * matches the regular expression in AMQPTOOLS_CLASSIC_QUEUES_REGEXP.
 */
export function durableQueueOptions(queueName: string): Options.AssertQueue {
  const options: Options.AssertQueue = { durable: true, autoDelete: false, exclusive: false }
  if (!isClassicQueue(queueName)) {
    // quorum queue has to be durable, so this type is only for these queues
    options.arguments = { 'x-queue-type': 'quorum' }
  }
  return options
}

// RabbitMQ answers 406 with this text when the queue already exists with another type
const QUEUE_TYPE_MISMATCH = /inequivalent arg '?x-queue-type/

function onChannel<T>(run: (cb: (err: any, ok: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => run((err, ok) => err ? reject(err) : resolve(ok)))
}

/**
 * Asserts a queue. When the queue already exists with another type (classic on the broker
 * and quorum requested, or the reverse), use the existing queue and log a warning, do not fail.
 * A type mismatch makes the broker close the channel (406), so a durable queue is declared
 * on a separate short-lived channel first and the shared channel stays open.
 * On a mismatch the shared channel only checks that the queue exists (checkQueue accepts any type).
 * ponytail: one extra channel per durable declare; Task caches declares, EventListener declares once per connect.
 */
export function assertQueueKeepExistingType(channel: Channel, queueName: string, options: Options.AssertQueue): Promise<Replies.AssertQueue> {
  if (!options.durable) {
    // only durable queues can be quorum, no mismatch is possible
    return onChannel<Replies.AssertQueue>((cb) => channel.assertQueue(queueName, options, cb))
  }
  return onChannel<Channel>((cb) => channelManager.connection.createChannel(cb)).then((probe) => {
    // the broker closes the probe channel on 406, the error also comes to the assertQueue callback
    probe.on('error', () => { })
    return onChannel<Replies.AssertQueue>((cb) => probe.assertQueue(queueName, options, cb)).then((ok) => {
      probe.close(() => { })
      return ok
    }, (err) => {
      if (!QUEUE_TYPE_MISMATCH.test(err.message)) {
        throw err
      }
      const requested = (options.arguments && options.arguments['x-queue-type']) || 'classic'
      console.warn(`amqptools: queue ${queueName} exists with another type, ${requested} was requested; using the existing queue`)
      return onChannel<Replies.AssertQueue>((cb) => channel.checkQueue(queueName, cb))
    })
  })
}
