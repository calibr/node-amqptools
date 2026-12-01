import { amqpManager as amqpTools } from "../index"
import { EventListener } from "../EventListener"
import { channelManager } from "../ChannelManager"
import * as http from "http"

require("should");

amqpTools.setConnectionURI("amqp://localhost");

// RabbitMQ management API used to inspect the created queue.
// Override for non-default setups, e.g. RABBITMQ_MGMT_URL=http://guest:guest@localhost:15673
const MGMT_URL = process.env.RABBITMQ_MGMT_URL || "http://guest:guest@localhost:15673";

function getQueueInfo(queueName: string): Promise<any> {
  const url = `${MGMT_URL}/api/queues/%2F/${encodeURIComponent(queueName)}`;
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`management API responded ${res.statusCode}: ${body}`));
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    }).on("error", reject);
  });
}

function deleteQueue(queueName: string): Promise<void> {
  return channelManager.getChannel().then((channel) => new Promise<void>((resolve, reject) => {
    channel.deleteQueue(queueName, {}, (err) => err ? reject(err) : resolve());
  }));
}

describe('queue type for event listeners/tasks', () => {
  beforeEach(function (done) {
    amqpTools.reconnect(() => done());
  });

  // quorum queues must be named, durable and non-exclusive, which only the persistent
  // listener queues are — the default/runtime ephemeral queues stay classic
  it('creates a quorum queue on rabbitmq for persistent event listeners', function (done) {
    this.timeout(10000);
    const emitter = new amqpTools.events('test-quorum');
    const listener: any = new EventListener(
      { runtime: 'test-quorum', exchange: 'test', topic: 'quorum', persistent: true },
      emitter
    );
    listener.listen(() => { }).then(async () => {
      const info = await getQueueInfo(listener.queueName);
      // the requested queue type is echoed back in the queue arguments
      info.arguments['x-queue-type'].should.equal('quorum');
      // and rabbitmq resolves the queue to an actual quorum queue
      info.type.should.equal('quorum');
      listener.cancel();
      await deleteQueue(listener.queueName);
      done();
    }).catch(done);
  });

  // task queues are always named, durable and non-exclusive, so they default to quorum
  it('creates a quorum queue on rabbitmq for tasks', function (done) {
    this.timeout(10000);
    // accessing amqpTools.tasks wires up Task.taskManager so task.queueName resolves
    const task = amqpTools.tasks.createTask('test-quorum-task-2', { title: 'noop', data: {} });
    task.processTask(() => { }).then(async () => {
      const info = await getQueueInfo(task.queueName);
      // the requested queue type is echoed back in the queue arguments
      info.arguments['x-queue-type'].should.equal('quorum');
      // and rabbitmq resolves the queue to an actual quorum queue
      info.type.should.equal('quorum');
      task.cancel();
      await deleteQueue(task.queueName);
      done();
    }).catch(done);
  })
  // a queue made as classic by an older amqptools must not crash the consumer (NIM-48909)
  it('uses an existing classic queue when quorum is requested and keeps the channel open', function (done) {
    this.timeout(10000);
    const task = amqpTools.tasks.createTask('test-classic-exists', { title: 'noop', data: {} });
    const sharedChannel = () => channelManager.channel;
    channelManager.getChannel().then((channel) => new Promise<void>((resolve, reject) => {
      // classic queue: no x-queue-type argument
      channel.assertQueue(task.queueName, { durable: true, autoDelete: false, exclusive: false }, (err) => err ? reject(err) : resolve());
    })).then(() => {
      const channelBefore = sharedChannel();
      return task.processTask(() => { }).then(() => {
        // the shared channel was not closed by a 406
        (sharedChannel() === channelBefore).should.equal(true);
        task.cancel();
        // a second consumer of the same queue also works
        const listener: any = new EventListener(
          { runtime: 'test', exchange: 'test', topic: 'classic', persistent: true },
          new amqpTools.events('test')
        );
        listener.queueName = task.queueName;
        return listener.assertQueue().then(() => { (sharedChannel() === channelBefore).should.equal(true); });
      });
    }).then(() => deleteQueue(task.queueName)).then(() => done()).catch(done);
  });
  it('uses an existing quorum queue when classic is requested and keeps the channel open', function (done) {
    this.timeout(10000);
    const task = amqpTools.tasks.createTask('test-quorum-exists', { title: 'noop', data: {} });
    const sharedChannel = () => channelManager.channel;
    channelManager.getChannel().then((channel) => new Promise<void>((resolve, reject) => {
      channel.assertQueue(task.queueName, { durable: true, autoDelete: false, exclusive: false, arguments: { 'x-queue-type': 'quorum' } }, (err) => err ? reject(err) : resolve());
    })).then(() => {
      const channelBefore = sharedChannel();
      process.env.AMQPTOOLS_USE_CLASSIC_QUEUES = '1';
      return task.processTask(() => { }).then(() => {
        (sharedChannel() === channelBefore).should.equal(true);
        task.cancel();
      });
    }).then(
      () => { delete process.env.AMQPTOOLS_USE_CLASSIC_QUEUES; return deleteQueue(task.queueName); },
      (err) => { delete process.env.AMQPTOOLS_USE_CLASSIC_QUEUES; throw err; }
    ).then(() => done()).catch(done);
  });
});
