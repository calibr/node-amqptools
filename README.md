# Amqptools

## Install

`npm install amqptools`

## Usage
### Initialize
```
import amqpTools = require('amqptools');
amqpTools.setConnectionURI(RABBITMQ_URL);
```

### Task start
```
var taskManager = amqpTools.tasks;
var newTask = taskManager.createTask('testTask', {title: "test", data: {value: 1}});
newTask.start(() => {
  should.exists(newTask.uuid);
}
```
### Task process
```
var taskManager = amqpTools.tasks;
taskManager.service = SERVICE_NAME;
taskManager.processTask(TASK_TYPE, function (taskdata, taskDone) {
    // Your task processor
    // invoke taskDone() when task is done
})

```

## Events
```
high level event emitter over amqp

each event should has format:
<exchange>:<topic>
```

## RPC
```
high level RPC over AMQP
action in format:
<exchange>:<topic>

request:
caller -> erpc:<exchange> (topic) -> processor
response:
processor -> replyTo -> caller
```

## Queue types

Named durable queues (task queues and persistent event listener queues) are declared as quorum queues. RabbitMQ rejects the declare (406 PRECONDITION_FAILED) when the queue exists with a different type.

- `AMQPTOOLS_USE_CLASSIC_QUEUES=1` - all queues are declared as classic queues.
- `AMQPTOOLS_CLASSIC_QUEUES_REGEXP` - only the queues with a full name that matches this regular expression are declared as classic queues. Use it when a service with quorum queues creates tasks for a service that still has classic queues.

The full queue name is `nimbus:jobs:queue:<taskType>` for tasks and `nimbus:listener:<runtime>:<exchange>:<topic>` for event listeners. Example: `AMQPTOOLS_CLASSIC_QUEUES_REGEXP=^nimbus:jobs:queue:notes:`
