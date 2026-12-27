/**
 * What should be updated, worded the same way in the Web and in VS Code.
 *
 * Core says where it and each backend stand (GET /api/v1/updates); a client
 * adds itself: the extension when it is older than Core, the Web page when
 * Core was updated under it and the tab still runs the old one.
 */

type Status = 'CURRENT' | 'OUTDATED' | 'NEWER' | 'UNKNOWN';

export interface UpdatesReport {
  core: { version: string; status: Status; latest?: { version: string; url?: string } };
  backends: { backendInstanceId: string; name: string; version?: string; status: Status; target?: string }[];
}

export interface UpdateNotice {
  /** Stable for one target version, so a notice dismissed stays dismissed until the next. */
  id: string;
  kind: 'core' | 'backend' | 'extension' | 'web';
  title: string;
  detail: string;
  /** Release notes, when there are some to read. */
  url?: string;
  backendInstanceId?: string;
}

/** -1, 0 or 1 for X.Y.Z versions, with or without a leading v; undefined when either is not one. */
export function compareVersions(a: string, b: string): number | undefined {
  const parse = (value: string) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value)?.slice(1).map(Number);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return undefined;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

const short = (version: string) => (/^[0-9a-f]{7,40}$/.test(version) ? version.slice(0, 7) : version);

export function updateNotices(
  report: UpdatesReport | undefined,
  client?: { extension?: string; loadedCore?: string },
): UpdateNotice[] {
  // An older Core, or a test double, may answer without these.
  if (!report?.core || !Array.isArray(report.backends)) return [];
  const notices: UpdateNotice[] = [];
  const core = report.core;
  if (client?.loadedCore && client.loadedCore !== core.version) {
    notices.push({
      id: `web:${core.version}`,
      kind: 'web',
      title: 'Reload to use the new version',
      detail: `Threavia was updated to ${core.version} while this page ran ${client.loadedCore}.`,
    });
  }
  if (core.status === 'OUTDATED' && core.latest) {
    notices.push({
      id: `core:${core.latest.version}`,
      kind: 'core',
      title: `Threavia ${core.latest.version} is available`,
      detail: `Core runs ${core.version}.`,
      url: core.latest.url,
    });
  }
  for (const backend of report.backends) {
    if (backend.status !== 'OUTDATED') continue;
    notices.push({
      id: `backend:${backend.backendInstanceId}:${backend.target ?? ''}`,
      kind: 'backend',
      title: `Update the backend ${backend.name}`,
      detail: `It runs ${short(backend.version ?? 'an unknown version')}, older than Core ${backend.target ?? core.version}; features Core offers may not work on it.`,
      backendInstanceId: backend.backendInstanceId,
    });
  }
  if (client?.extension && compareVersions(client.extension, core.version) === -1) {
    notices.push({
      id: `extension:${core.version}`,
      kind: 'extension',
      title: 'Update the Threavia extension',
      detail: `The extension is ${client.extension}, older than Core ${core.version}.`,
    });
  }
  return notices;
}

/** The notice of one backend, for a badge next to it. */
export function backendUpdate(report: UpdatesReport | undefined, backendInstanceId: string): UpdateNotice | undefined {
  return updateNotices(report).find((notice) => notice.backendInstanceId === backendInstanceId);
}
