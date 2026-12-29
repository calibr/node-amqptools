import { amqpManager as amqpTools } from "../index";
import { channelManager } from "../ChannelManager";
import { wait } from "./util";
import net = require("net");
import should = require("should");

// a TCP proxy in front of the local broker: closing it drops the connection and refuses new ones
const PROXY_PORT = 56721;
let proxy: net.Server;
let sockets: net.Socket[] = [];

function openProxy() {
  return new Promise<void>((resolve) => {
    proxy = net.createServer((client) => {
      const broker = net.connect(5672, "localhost");
      sockets.push(client, broker);
      client.on("error", () => broker.destroy());
      broker.on("error", () => client.destroy());
      client.pipe(broker).pipe(client);
    });
    proxy.listen(PROXY_PORT, () => resolve());
  });
}

function closeProxy() {
  return new Promise<void>((resolve) => {
    proxy.close(() => resolve());
    sockets.forEach((socket) => socket.destroy());
    sockets = [];
  });
}

describe("Connection drop", () => {
  const { randomReconnectionInterval, maxReconnectionAttempts } = channelManager;
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  const onConnectionError = () => {};
  const events: any = new amqpTools.events("connection-drop");

  before(async () => {
    channelManager.randomReconnectionInterval = false;
    channelManager.on("error", onConnectionError);
    process.on("unhandledRejection", onRejection);
    amqpTools.tasks.service = "amqpTest";
    await openProxy();
    await new Promise<void>((resolve) => channelManager.disconnect(resolve));
    amqpTools.setConnectionURI("amqp://localhost:" + PROXY_PORT);
    await channelManager.getChannel();
  });

  after(async () => {
    const channel = await channelManager.getChannel();
    for (const queue of [
      "nimbus:listener:connection-drop:drop:slow",
      "nimbus:jobs:queue:drop-task",
      "nimbus:jobs:queue:drop-slow-task",
      "nimbus:jobs:queue:drop-late-task",
    ]) {
      await new Promise((resolve) => channel.deleteQueue(queue, {}, resolve));
    }
    channelManager.randomReconnectionInterval = randomReconnectionInterval;
    channelManager.maxReconnectionAttempts = maxReconnectionAttempts;
    await new Promise<void>((resolve) => channelManager.disconnect(resolve));
    await closeProxy();
    channelManager.removeListener("error", onConnectionError);
    process.removeListener("unhandledRejection", onRejection);
    amqpTools.setConnectionURI("amqp://localhost");
  });

  async function dropConnection() {
    const closed = new Promise((resolve) => channelManager.connection.once("close", resolve));
    await closeProxy();
    await closed;
  }

  function countConsumers(queue: string) {
    return new Promise<number>((resolve, reject) => {
      channelManager.channel.checkQueue(queue, (err, ok) => err ? reject(err) : resolve(ok.consumerCount));
    });
  }

  it("should send events and tasks published during the drop after the reconnect", async () => {
    const received = [];
    await new Promise<void>((resolve, reject) => {
      events.on("drop:event", (message) => received.push(message), (err) => err ? reject(err) : resolve());
    });
    await amqpTools.tasks.processTask("drop-task", (task, done) => {
      received.push(task.title);
      done();
    });

    await dropConnection();
    events.emit("drop:event", "event");
    amqpTools.tasks.createTask("drop-task", { title: "task", data: {} }).submit();
    // at least one reconnect attempt fails in this time
    await wait(1500);
    received.should.eql([]);

    await openProxy();
    await wait(2000);
    received.sort().should.eql(["event", "task"]);
    rejections.should.eql([]);
  });

  it("should not ack a message on a channel that did not deliver it", async () => {
    const acks = [];
    await new Promise<void>((resolve, reject) => {
      events.on({ event: "drop:slow", autoAck: false, persistent: true }, (message, extra) => {
        acks.push(extra.ack);
      }, (err) => err ? reject(err) : resolve());
    });
    events.emit("drop:slow", "slow");
    await wait(500);
    acks.length.should.equal(1);

    await dropConnection();
    acks[0]();
    await openProxy();
    await wait(2000);

    const channel = channelManager.channel;
    acks.length.should.equal(2);
    acks[1]();
    await wait(500);
    should(channelManager.channel).equal(channel);
    rejections.should.eql([]);
  });

  it("should not fail when a task ends after the drop", async () => {
    const callbacks = [];
    await amqpTools.tasks.processTask("drop-slow-task", (task, done) => callbacks.push(done));
    await amqpTools.tasks.createTask("drop-slow-task", { title: "task", data: {} }).submit();
    await wait(500);
    callbacks.length.should.equal(1);

    await dropConnection();
    callbacks[0]();
    await openProxy();
    await wait(2000);

    const channel = channelManager.channel;
    callbacks.length.should.equal(2);
    callbacks[1]();
    await wait(500);
    should(channelManager.channel).equal(channel);
    rejections.should.eql([]);
  });

  it("should attach a listener that starts during the drop one time", async () => {
    await dropConnection();
    const eventAttached = new Promise<void>((resolve, reject) => {
      events.on("drop:late", () => {}, (err) => err ? reject(err) : resolve());
    });
    const taskAttached = amqpTools.tasks.processTask("drop-late-task", (task, done) => done());
    await openProxy();
    await Promise.all([eventAttached, taskAttached]);
    await wait(500);

    (await countConsumers("nimbus:listener:connection-drop:drop:late")).should.equal(1);
    (await countConsumers("nimbus:jobs:queue:drop-late-task")).should.equal(1);

    // the next drop must attach them again
    await dropConnection();
    await openProxy();
    await wait(2000);
    (await countConsumers("nimbus:listener:connection-drop:drop:late")).should.equal(1);
    (await countConsumers("nimbus:jobs:queue:drop-late-task")).should.equal(1);
    rejections.should.eql([]);
  });

  it("should attach the listeners again when the connection drops while they attach", async () => {
    await dropConnection();
    const reconnected = new Promise<void>((resolve) => channelManager.once("reconnect", resolve));
    await openProxy();
    await reconnected;
    await dropConnection();
    await openProxy();
    await wait(2000);

    (await countConsumers("nimbus:listener:connection-drop:drop:late")).should.equal(1);
    (await countConsumers("nimbus:jobs:queue:drop-late-task")).should.equal(1);
    rejections.should.eql([]);
  });

  it("should fail the waiting callers when the reconnect attempts end", async () => {
    channelManager.maxReconnectionAttempts = 1;
    const mochaListeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    const uncaught = new Promise<Error>((resolve) => process.once("uncaughtException", resolve));

    await dropConnection();
    events.emit("drop:event", "lost");
    const awaited = amqpTools.createEvent({ exchange: "drop", topic: "event" }).send("lost").then(() => null, (err) => err);

    (await uncaught).message.should.equal("Fail to establish a connection with rabbitmq");
    mochaListeners.forEach((listener) => process.on("uncaughtException", listener));
    should((await awaited).code).equal("ECONNREFUSED");
    await wait(50);
    rejections.should.eql([]);

    await openProxy();
  });
});
