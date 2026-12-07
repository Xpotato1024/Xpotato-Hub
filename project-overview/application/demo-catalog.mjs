import {decisions, edges, owners, projects, repositories, tasks} from "../demo.mjs";
import {taskCatalog} from "./task-scope.mjs";

export const demoCatalog = taskCatalog({decisions, edges, owners, projects, repositories, tasks});
