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
// queues that exist on the broker as classic although we ask for quorum
const classicOnBroker = new Set<string>()

function withoutQueueType(options: Options.AssertQueue): Options.AssertQueue {
  const { arguments: args, ...rest } = options
  const { 'x-queue-type': _type, ...otherArgs } = args || {}
  return Object.keys(otherArgs).length ? { ...rest, arguments: otherArgs } : rest
}

function assertOn(channel: Channel, queueName: string, options: Options.AssertQueue): Promise<Replies.AssertQueue> {
  return new Promise((resolve, reject) => {
    channel.assertQueue(queueName, options, (err, ok) => err ? reject(err) : resolve(ok))
  })
}

/**
 * Asserts a queue. When the options ask for a queue type and the queue already exists
 * with another type (for example a classic queue made by an older amqptools), use the
 * existing queue and log a warning, do not fail.
 * A type mismatch makes the broker close the channel (406), so the typed declare is done
 * on a separate short-lived channel and the shared channel stays open.
 */
export function assertQueueKeepExistingType(channel: Channel, queueName: string, options: Options.AssertQueue): Promise<Replies.AssertQueue> {
  const queueType = options.arguments && options.arguments['x-queue-type']
  if (!queueType) {
    return assertOn(channel, queueName, options)
  }
  if (classicOnBroker.has(queueName)) {
    return assertOn(channel, queueName, withoutQueueType(options))
  }
  return new Promise((resolve, reject) => {
    channelManager.connection.createChannel((err, probe: Channel) => {
      if (err) return reject(err)
      // the broker closes the probe channel on 406, the error also comes to the callback below
      probe.on('error', () => { })
      probe.assertQueue(queueName, options, (err, ok) => {
        if (!err) {
          probe.close(() => { })
          return resolve(ok)
        }
        if (!QUEUE_TYPE_MISMATCH.test(err.message)) {
          return reject(err)
        }
        console.warn(`amqptools: queue ${queueName} exists with another type, ${queueType} was requested; using the existing queue`)
        classicOnBroker.add(queueName)
        assertOn(channel, queueName, withoutQueueType(options)).then(resolve, reject)
      })
    })
  })
}
