import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';

export const confirmationMessage = '执行器租约已到期，现有记录不足以证明本次工作已完成。待确认，请核对成果和投递回执。';

export function issueLease(task, now, ttl) {
  return {id: randomUUID(), expiresAt: now + ttl, artifactVersion: task.artifactVersion};
}

// Evidence is recorded by the executor for this particular lease. An old output, a
// partial write, a progress report or a path which merely exists cannot prove completion.
export async function confirmedOutput(row) {
  const proof = row.evidence;
  if (!proof || proof.leaseId !== row.lease.id || proof.complete !== true) return false;
  if (proof.files?.length) {
    for (const file of proof.files) {
      if (!file.path || !/^[a-f0-9]{64}$/.test(file.sha256)) return false;
      try {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file.path)) hash.update(chunk);
        if (hash.digest('hex') !== file.sha256) return false;
      } catch {
        return false;
      }
    }
  }
  return Boolean(proof.files?.length || proof.receipt || proof.artifactVersion > row.lease.artifactVersion);
}
