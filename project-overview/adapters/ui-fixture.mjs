import {demoFrame, projects, tasks} from "./synthetic.mjs";
import {demoCatalog} from "../application/demo-catalog.mjs";
import {prepareFrame} from "../application/progress.mjs";
import {readDemoHistory} from "./history-demo.mjs";

/** The fixture is selected only by the server's explicit source contract. */
export function createFixtureSource(win) {
  const startedAt = win.performance.now();
  let bucket = -1;
  let frame;
  return {
    read() {
      const elapsed = Math.max(0, (win.performance.now() - startedAt) / 1000);
      const nextBucket = Math.floor(elapsed / 5) * 5;
      if (nextBucket !== bucket) {
        frame = prepareFrame(demoFrame(nextBucket), tasks);
        bucket = nextBucket;
      }
      return {status:"ready", catalog:demoCatalog, projects, tasks, frame,
        capabilities:{decisions:true, ci:true, history:true, runs:true}, readHistory:readDemoHistory};
    },
  };
}
