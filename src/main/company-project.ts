import { listProjects } from './projects.js';

/** The CEO-designated Empresa project id prefix, shared with the Company's approval scope. */
export const COMPANY_PROJECT_PREFIX = '436fdcf5';

/** Whether this id is the one (and only one) live Empresa project. */
export async function isCompanyProjectId(projectId: string | null | undefined): Promise<boolean> {
  if (!projectId) return false;
  const matches = (await listProjects()).filter(project => project.id.toLowerCase().startsWith(COMPANY_PROJECT_PREFIX) && !project.ungrouped);
  return matches.length === 1 && matches[0]!.id === projectId;
}
