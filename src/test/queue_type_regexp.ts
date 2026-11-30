import { amqpManager as amqpTools } from "../index"
import { channelManager } from "../ChannelManager"
import { durableQueueOptions } from "../queueOptions"

require("should");

amqpTools.setConnectionURI("amqp://localhost");

const CLASSIC_TASK = 'test-classic-regexp:task';
const CLASSIC_QUEUE = 'nimbus:jobs:queue:' + CLASSIC_TASK;

describe('AMQPTOOLS_CLASSIC_QUEUES_REGEXP', () => {
  beforeEach(function (done) {
    process.env.AMQPTOOLS_CLASSIC_QUEUES_REGEXP = '^nimbus:jobs:queue:test-classic-regexp:';
    amqpTools.reconnect(() => done());
  });

  afterEach(() => {
    delete process.env.AMQPTOOLS_CLASSIC_QUEUES_REGEXP;
  });

  it('requests a classic queue only for the names that match', () => {
    durableQueueOptions(CLASSIC_QUEUE).should.not.have.property('arguments');
    durableQueueOptions('nimbus:jobs:queue:other:task').arguments['x-queue-type'].should.equal('quorum');

    delete process.env.AMQPTOOLS_CLASSIC_QUEUES_REGEXP;
    durableQueueOptions(CLASSIC_QUEUE).arguments['x-queue-type'].should.equal('quorum');
  });

  // a service with quorum queues creates a task for a service that still has classic queues:
  // rabbitmq rejects a quorum declare of the existing classic queue with 406
  it('submits a task to a queue that exists as classic', function (done) {
    this.timeout(10000);
    channelManager.getChannel().then((channel) => {
      // the queue as its owner declared it: durable, no x-queue-type
      channel.assertQueue(CLASSIC_QUEUE, { durable: true, autoDelete: false }, (err) => {
        if (err) return done(err);
        amqpTools.tasks.service = 'amqpTest';
        const task = amqpTools.tasks.createTask(CLASSIC_TASK, { title: 'noop', data: {} });
        task.start()
          .then(() => channel.deleteQueue(CLASSIC_QUEUE, {}, (deleteErr) => done(deleteErr)))
          .catch(done);
      });
    });
  });
});
