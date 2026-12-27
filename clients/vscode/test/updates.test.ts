import { describe, expect, it } from 'vitest';

import { backendUpdate, compareVersions, updateNotices, type UpdatesReport } from '../../shared/updates';

const report: UpdatesReport = {
  core: { version: '0.49.0', status: 'OUTDATED', latest: { version: '0.50.0', url: 'https://example/v0.50.0' } },
  backends: [
    { backendInstanceId: 'a', name: 'laptop', version: '4d354624', status: 'OUTDATED', target: '0.49.0' },
    { backendInstanceId: 'b', name: 'osmium', version: '9a1be3b', status: 'NEWER', target: '0.49.0' },
    { backendInstanceId: 'c', name: 'pod', version: '0.49.0', status: 'CURRENT', target: '0.49.0' },
  ],
};

describe('update notices', () => {
  it('compares release versions only', () => {
    expect(compareVersions('0.9.0', '0.10.0')).toBe(-1);
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('1.0.0', '0.99.9')).toBe(1);
    expect(compareVersions('dev', '1.0.0')).toBeUndefined();
  });

  it('names what lags behind and nothing else', () => {
    const notices = updateNotices(report, { extension: '0.48.1', loadedCore: '0.48.0' });
    expect(notices.map((notice) => notice.kind)).toEqual(['web', 'core', 'backend', 'extension']);
    expect(notices[1]).toMatchObject({ title: 'Threavia 0.50.0 is available', url: 'https://example/v0.50.0' });
    expect(notices[2]).toMatchObject({ title: 'Update the backend laptop', backendInstanceId: 'a' });
    expect(notices[2].detail).toContain('4d35462,');
    expect(new Set(notices.map((notice) => notice.id)).size).toBe(4);
  });

  it('stays quiet when everything is current', () => {
    const current: UpdatesReport = { core: { version: '0.50.0', status: 'CURRENT' }, backends: [report.backends[2]] };
    expect(updateNotices(current, { extension: '0.50.0', loadedCore: '0.50.0' })).toEqual([]);
    expect(updateNotices(current, { extension: '0.51.0' })).toEqual([]);
    expect(updateNotices(undefined)).toEqual([]);
  });

  it('finds the notice of one backend', () => {
    expect(backendUpdate(report, 'a')?.kind).toBe('backend');
    expect(backendUpdate(report, 'b')).toBeUndefined();
  });
});
