export function projectIds(value, projects) {
  if (value === "*") return projects.map(project => project.id);
  const ids = new Set(value?.split(","));
  return projects.filter(project => ids.has(project.id)).map(project => project.id);
}

export function projectValue(ids, projects) {
  return ids.length && ids.length === projects.length ? "*" : ids.join(",");
}
