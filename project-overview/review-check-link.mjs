import {demoFrame, tasks} from "./demo.mjs";
import {readTask} from "./application/progress.mjs";
import {reviewLocation, reviewRoute} from "./application/review-route.mjs";

// Only the standalone browser checks launch exercises from a task detail.
export function reviewCheckLink(doc) {
  if (doc.querySelector("#task-detail").hidden || doc.querySelector("#task-review")) {
    throw new Error("Expected a task detail without a review exercise action");
  }
  const query = new URL(doc.URL).searchParams;
  const task = tasks.find(item => item.id === query.get("task"));
  const route = task && reviewRoute(task, readTask(demoFrame(0), task).review);
  if (!route) throw new Error("No exercise route for the selected task");
  const link = doc.createElement("a");
  link.href = reviewLocation(route, task.id, query.get("project"));
  return link;
}
