import { Options } from "amqplib"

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
