// Apply before pagination so older event rows cannot hide later visible events.
export const VISIBLE_EVENT_KIND_SQL = `events.task_id IS NULL
  AND events.type NOT GLOB 'taskgraph.*' AND events.type NOT GLOB 'task.*'
  AND events.type NOT GLOB 'wrenyard.taskgraph*' AND events.type NOT GLOB 'foreman.taskgraph*'`
