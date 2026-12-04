# Practical Git Workflows, Advanced Techniques & Recovery

## Practical Workflows

### Workflow 1: Clean Up Feature Branch Before PR

```bash
git checkout feature/user-auth
git rebase -i main
# Squash typos, reword commits, reorder or drop unnecessary commits
git push --force-with-lease origin feature/user-auth
```

### Workflow 2: Apply Hotfix to Multiple Releases

```bash
git checkout main && git commit -m "fix: critical security patch"
git checkout release/2.0 && git cherry-pick abc123
git checkout release/1.9 && git cherry-pick abc123
# On conflict: git cherry-pick --continue | --abort
```

### Workflow 3: Find Bug Introduction

```bash
git bisect start HEAD v2.1.0
git bisect run npm test
git bisect reset
```

### Workflow 4: Multi-Branch Development via Managed Worktree

```bash
project_root="$(git rev-parse --show-toplevel)"
hotfix_worktree="$project_root/.worktree/hotfix-critical-bug"
mkdir -p "$project_root/.worktree"
git -C "$project_root" check-ignore -q .worktree/
git -C "$project_root" worktree add "$hotfix_worktree" hotfix/critical-bug
cd "$hotfix_worktree" && git commit -m "fix: resolve critical bug" && git push origin hotfix/critical-bug
cd "$project_root" && git fetch origin && git cherry-pick hotfix/critical-bug
git -C "$hotfix_worktree" status --short
git -C "$project_root" worktree remove "$hotfix_worktree"
```

### Workflow 5: Recover from Mistakes

```bash
git reflog
git reset --hard def456
# Or branch from lost commit:
git branch recovery def456
```

## Advanced Techniques

- **Rebase vs Merge**: Rebase local feature branches (`git fetch origin && git rebase origin/main`) before PR; merge public shared branches (`git merge origin/main`).
- **Autosquash**: `git commit --fixup <sha>` then `git rebase -i --autosquash main`.
- **Split Commit**: `git rebase -i HEAD~3`, mark `edit`, run `git reset HEAD^`, stage/commit chunks, then `git rebase --continue`.
- **Partial Cherry-Pick**: `git checkout <sha> -- path/to/file1 path/to/file2` then commit.

## Best Practices & Pitfalls

1. Always use `git push --force-with-lease` (never bare `--force` on shared branches).
2. Rebase only unshared local commits; create a backup branch (`git branch backup-branch`) before risky rewrites.
3. Keep commits atomic and verify tests before force-pushing.
4. Create Worktrees strictly under `<projectRoot>/.worktree/<managedName>` and remove only verified clean paths.
5. Commit or stash before running `git bisect`.

## Recovery Commands

```bash
git rebase --abort
git merge --abort
git cherry-pick --abort
git bisect reset
git restore --source=abc123 path/to/file
git reset --soft HEAD^
git reset --hard HEAD^
git reflog && git branch recovered-branch abc123
```
