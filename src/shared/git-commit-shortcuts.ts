export const commitCodeShortcut = {
  id: 'commit-code',
  label: '提交代码',
  prompt: '请检查并提交本次任务相关的代码改动，编写清晰的提交说明。',
};

export const commitAndPushCodeShortcut = {
  id: 'commit-and-push-code',
  label: '提交并推送代码',
  prompt: '请检查本次任务相关的代码改动，编写清晰的提交说明并提交，然后将当前分支推送到对应的远程分支。',
};

export const mergePushCleanupShortcut = {
  id: 'merge-push-cleanup',
  label: '合并推送清理',
  prompt: '如果不是在主分支上开发的，要合并回主分支并清理 worktree，否则直接提交并推送',
};

export const gitCommitShortcuts = [commitCodeShortcut, commitAndPushCodeShortcut];
export const completionGitShortcuts = [...gitCommitShortcuts, mergePushCleanupShortcut];
