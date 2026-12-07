import {projects, repositories, tasks} from "../demo.mjs";
import {mapLocation} from "./map-route.mjs";
import {projectIds, projectValue} from "./project-selection.mjs";
import {reviewLocation, reviewRoute} from "./review-route.mjs";
import {indexProjects} from "../domain/project-origin.mjs";

export const workViews = Object.freeze({
  attention: "あなたの対応", projects: "プロジェクト一覧", search: "全タスク検索",
});

// Explicit human decisions for the demo, keyed to the overview's task IDs.
const decisions = new Map([
  ["HUB-027", {
    question: "レビュー結果を受け入れて次の作業へ進めるか",
    nextAction: "タスクの経緯を確認し、追加確認が必要か判断する。",
  }],
  ["task:viewer:sim:pr:122", {
    question: "Sim の検証結果を後続タスクへ引き継げるか",
    nextAction: "模擬レビューで差分と CI を確認する。",
    review: {repositoryId: "repo:viewer:sim", pr: "#122"},
  }],
]);

const projectsById = indexProjects(projects);
const repositoryNames = new Map(repositories.map(({id, name}) => [id, name]));
const normalize = text => text.normalize("NFKC").toLowerCase();

export function readWorkRoute(query) {
  const requested = query.get("view");
  const view = Object.hasOwn(workViews, requested) ? requested : "attention";
  const project = projectValue(projectIds(query.get("project") ?? "*", projects), projects);
  return {view, project, query: view === "search" ? query.get("q")?.slice(0, 120).trim() ?? "" : ""};
}

export function workLocation({view, project, query}) {
  const params = new URLSearchParams({view});
  if (project !== "*") params.set("project", project);
  if (view === "search" && query) params.set("q", query);
  return "./work.html?" + params;
}

export function readWorkRows({view, project, query}) {
  const ids = projectIds(project, projects);
  if (view === "projects") {
    return projects.filter(({id}) => ids.includes(id)).map(project => ({
      project,
      count: tasks.filter(task => task.projectId === project.id).length,
      href: mapLocation(null, project.id, "overview", "branch"),
    }));
  }

  const terms = normalize(query).split(/\s+/u).filter(Boolean);
  return tasks.filter(task => ids.includes(task.projectId)).flatMap(task => {
    const decision = decisions.get(task.id);
    if (view === "attention" && !decision) return [];
    const project = projectsById.get(task.projectId);
    const repositoryName = repositoryNames.get(task.repositoryId);
    const searchable = [task.title, task.id, task.code, task.projectId, project?.name, repositoryName, decision?.nextAction];
    if (!terms.every(term => searchable.some(value => value && normalize(value).includes(term)))) return [];

    const review = reviewRoute(task, decision?.review);
    return [{...task, project, repositoryName, decision,
      detailHref: mapLocation(task.id, task.projectId, "overview", "task"),
      reviewHref: review?.fixture ? reviewLocation(review, task.id, task.projectId) : null,
    }];
  });
}
