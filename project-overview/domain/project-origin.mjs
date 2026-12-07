// GraphQL node IDs are opaque. Identity never depends on a title, slug or number.
export function isProjectV2NodeId(value) {
  return typeof value === "string" && /^[!-~]{1,512}$/.test(value);
}

export function projectOrigin(project) {
  const origin = project?.origin;
  if (origin?.kind === "hub") return {kind: "hub"};
  if (origin?.kind === "github-project-v2" && isProjectV2NodeId(origin.nodeId)) {
    return {kind: origin.kind, nodeId: origin.nodeId};
  }
  return null;
}

export function projectKey(project) {
  const origin = projectOrigin(project);
  if (origin?.kind === "github-project-v2") return "github-project-v2:" + encodeURIComponent(origin.nodeId);
  if (origin?.kind === "hub" && typeof project.id === "string" && project.id) return "hub:" + project.id;
  return null;
}

export function indexProjects(projects) {
  const byId = new Map();
  const keys = new Set();
  for (const project of projects) {
    const key = projectKey(project);
    if (byId.has(project.id) || (key !== null && keys.has(key))) {
      throw new Error("Duplicate project identity");
    }
    byId.set(project.id, project);
    if (key !== null) keys.add(key);
  }
  return byId;
}
