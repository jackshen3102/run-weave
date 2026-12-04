---
name: git-advanced-workflows
description: "Git 进阶工作流（rebase、cherry-pick、bisect、reflog、worktree）；Agent 新建 Worktree 须在父项目 .worktree 下。"
---

# Git Advanced Workflows

Master advanced Git techniques to maintain clean history, collaborate effectively, and recover from any situation with confidence.

## Do not use this skill when

- The task is unrelated to git advanced workflows
- You need a different domain or tool outside this scope

## Instructions

- Clarify goals, constraints, and required inputs.
- Apply relevant best practices and validate outcomes.
- Provide actionable steps and verification.
- If detailed examples are required, open `resources/implementation-playbook.md`.

## Use this skill when

- Cleaning up commit history before merging
- Applying specific commits across branches
- Finding commits that introduced bugs
- Working on multiple features simultaneously
- Recovering from Git mistakes or lost commits
- Managing complex branch workflows
- Preparing clean PRs for review
- Synchronizing diverged branches

## Core Concepts

### 1. Interactive Rebase

Interactive rebase is the Swiss Army knife of Git history editing.

**Common Operations:**

- `pick`: Keep commit as-is
- `reword`: Change commit message
- `edit`: Amend commit content
- `squash`: Combine with previous commit
- `fixup`: Like squash but discard message
- `drop`: Remove commit entirely

**Basic Usage:**

```bash
# Rebase last 5 commits
git rebase -i HEAD~5

# Rebase all commits on current branch
git rebase -i $(git merge-base HEAD main)

# Rebase onto specific commit
git rebase -i abc123
```

### 2. Cherry-Picking

Apply specific commits from one branch to another without merging entire branches.

```bash
# Cherry-pick single commit
git cherry-pick abc123

# Cherry-pick range of commits (exclusive start)
git cherry-pick abc123..def456

# Cherry-pick without committing (stage changes only)
git cherry-pick -n abc123

# Cherry-pick and edit commit message
git cherry-pick -e abc123
```

### 3. Git Bisect

Binary search through commit history to find the commit that introduced a bug.

```bash
# Start bisect
git bisect start

# Mark current commit as bad
git bisect bad

# Mark known good commit
git bisect good v1.0.0

# Git will checkout middle commit - test it
# Then mark as good or bad
git bisect good  # or: git bisect bad

# Continue until bug found
# When done
git bisect reset
```

**Automated Bisect:**

```bash
# Use script to test automatically
git bisect start HEAD v1.0.0
git bisect run ./test.sh

# test.sh should exit 0 for good, 1-127 (except 125) for bad
```

### 4. Worktrees

Work on multiple branches simultaneously without stashing or switching.

For every Worktree created by an Agent, use the task's assigned parent Project root and place the Worktree at the direct-child path `<projectRoot>/.worktree/<managedName>`.

- Treat `projectRoot` as the current Runweave parent Project, not the Git common-dir checkout. A parent Project may itself be a linked Worktree.
- If the current cwd is already `<projectRoot>/.worktree/<name>`, create any additional Worktree as its sibling under the same parent Project; never create nested `.worktree/<name>/.worktree/<other>` directories.
- Use a short lowercase ASCII slug for `managedName`. Keep the directory name separate from a branch name containing `/`.
- Before creation, reject a symlinked `.worktree` root, ensure the root `/.worktree/` path is Git-ignored, and inspect `git worktree list --porcelain` for path or branch collisions.
- Do not create new Worktrees in `/tmp`, `/private/tmp`, repository siblings, `.trae/worktrees`, or another tool-private directory. Existing Worktrees outside `.worktree` may continue to be used when the task is already bound to them; do not migrate them implicitly.
- Remove only the exact managed Worktree after checking that it is clean and no task-owned runtime still uses it. Do not use broad `git worktree prune` or forced removal as routine cleanup.

```bash
# Run from the assigned parent Project root
project_root="$(git rev-parse --show-toplevel)"
worktree_root="$project_root/.worktree"
baseline_revision="<exact-baseline-revision>"

# The repository must ignore /.worktree/ before creation
test ! -L "$worktree_root"
mkdir -p "$worktree_root"
git -C "$project_root" check-ignore -q .worktree/

# Inspect exact registered identities before changing them
git -C "$project_root" worktree list --porcelain

# Add new worktree for feature branch
git -C "$project_root" worktree add \
  "$worktree_root/feature-new-feature" \
  feature/new-feature

# Add worktree and create new branch
git -C "$project_root" worktree add \
  -b bugfix/urgent \
  "$worktree_root/bugfix-urgent" \
  main

# Add detached validation worktree from an exact baseline
git -C "$project_root" worktree add \
  --detach \
  "$worktree_root/validate-terminal-state" \
  "$baseline_revision"

# Remove one clean, no-longer-used worktree and verify the registration is gone
git -C "$worktree_root/feature-new-feature" status --short
git -C "$project_root" worktree remove \
  "$worktree_root/feature-new-feature"
git -C "$project_root" worktree list --porcelain
```

### 5. Reflog

Your safety net - tracks all ref movements, even deleted commits.

```bash
# View reflog
git reflog

# View reflog for specific branch
git reflog show feature/branch

# Restore deleted commit
git reflog
# Find commit hash
git checkout abc123
git branch recovered-branch

# Restore deleted branch
git reflog
git branch deleted-branch abc123
```

## Practical Workflows, Pitfalls & Recovery

Detailed recipes (PR cleanup rebase, multi-release hotfix cherry-pick, automated bisect, autosquash, commit splitting, and recovery commands) live in [references/workflows-and-recovery.md](./references/workflows-and-recovery.md).

Core guardrails:

- Use `--force-with-lease` instead of `--force`; never rebase shared public branches.
- Always create Agent Worktrees under `<projectRoot>/.worktree/<managedName>` and remove only verified clean paths.
- Create a backup branch before risky history rewrites and keep working tree clean before `git bisect`.
