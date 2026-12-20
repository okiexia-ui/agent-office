// Coordinator API (async). dir is the private coordinator state directory. Pass the
// original validated projectPath and identity ("dev:ino") and projects.validateFolder
// as validateFolder. A detached sibling must fit inside the authorized workspace.
//
// ensureProjectWorktree({dir, goalId, taskId, projectPath, identity, validateFolder, signal?})
//   -> worktree = {projectPath, identity, baseCommit, goalId, taskId}. Reuse for retries.
// Pass {dir, worktree} plus the tree's project_path / project_identity to execute and
// check. They record task.attempts (1-based) automatically. After independent review:
// recordWorktreeReview({dir, worktree, attempt, reviewer, passed, reason}) -> receipt
// readWorktreeEvidence({dir, worktree, attempt}) -> null or receipt with
//   {goalId, taskId, attempt, projectPath, identity, baseCommit, snapshot, current,
//    diff, files, summary, artifact, checks, review}. files is an array of relative
//   paths. checks is null or {passed, reason, exitCode}, review is null or
//   {reviewer, passed, reason}. Only current receipts match the files on disk.
