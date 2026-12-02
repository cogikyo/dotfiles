---
name: colab
description: Use when a task needs a GPU for training, fine-tuning, batch inference, or evals, or mentions Colab, compute units, or GPU credits.
---

# Colab

Run GPU jobs on the user's Colab compute units with `job.sh` in this skill directory.
It wraps Google's `colab` CLI at a pinned version, runs one command per VM under an hours cap, and releases the VM after a grace period.

> [!IMPORTANT] Get the user's yes before every `start`
>
> State the GPU, the hours cap, and the estimate: rate × (hours + grace / 60), plus setup time.
> `job.sh smoke` is the only exception.

Units are paid balance, and a VM bills from assignment until release whether or not the command is doing work.
The balance in `colab usage` is debited many minutes late, so `job.sh` estimates units as the rate read at launch times VM time.
That rate covers every active VM on the account, and the estimate is an upper bound after self-release.

## GPUs

| `--gpu` | Units per hour           |
| ------- | ------------------------ |
| T4      | ~1.24                    |
| L4      | ~1.9                     |
| A100    | ~7 (40 GB), ~8.9 (80 GB) |
| G4      | ~10                      |
| H100    | ~18                      |

The rates are approximate and drift; `job.sh status` shows the live account rate while a VM runs.
`--high-mem` requests a high-RAM machine shape.
A refused GPU fails `start` without a fallback; ask the user before trying another GPU.

## Run a job

1. Start the job; it returns once the command is running:
   `job.sh start NAME --gpu GPU --hours H [--grace MIN] [--src DIR] [--env NAME]... [--high-mem] -- CMD...`
   - CMD is an argv list without a shell; wrap a pipeline in `bash -c '...'`.
   - CMD runs in `/content/job/src` with `--src`, otherwise in `/content/job`, and logs to `/content/job/log`.
   - At the hours cap the job is killed with exit 124.
   - When CMD ends, the VM waits `--grace` minutes (default 15) for a fetch, then releases itself.
   - A failed `start` releases its VM and clears local state, so it is safe to rerun.
2. Run `job.sh wait NAME` as a background shell; it exits with CMD's status.
   It gives up 10 minutes after the hours cap plus grace if no exit code appears.
   - `job.sh status NAME` shows the job state, the log tail, VM time, the estimated units, and the balance.
   - `job.sh logs NAME [-n N]` shows more of the log.
3. Fetch results before the grace window ends: `job.sh fetch NAME REMOTE_PATH LOCAL_DIR` copies a file or directory.
4. Run `job.sh stop NAME` every time: it releases the VM, prints the estimated units, and clears local state.
   It is safe after self-release, after a crash, and twice; run it when `start` refuses a name or says to.

Use `job.sh` instead of `colab run` or a bare `colab exec`.
`colab run` leaks the VM on a signal, and `colab exec` fails after 30 seconds without output unless given `--timeout 0`.
Each VM allows few concurrent SSH sessions, so avoid parallel `status` or `logs` calls beside `wait`.

## Long runs

- **Checkpoint** under `/content/job/`, and fetch checkpoints periodically, because a release deletes the VM's disk.
- **Size the cap** to the expected run time plus margin, because the cap kills CMD wherever it is.
- **Watch the balance** with `status`, and stop the job before the balance can reach zero.
  At zero, free-tier rules return and remote control and SSH stop working.

## Data

Send code with `--src`, which copies the directory over SSH; leave out datasets, environments, and checkpoints.
Download large datasets and models on the VM from the Hugging Face Hub or URLs as part of CMD.
Pass a token such as `HF_TOKEN` with `--env HF_TOKEN`, repeatable; the variable must be exported and non-empty.
`start` sends its value over SSH stdin to a root-only file that only CMD's environment reads; the cell deletes the file at launch.
Keep tokens out of CMD itself, because local state and the CLI's history store it.

## Setup and checks

When a command prints `Colab sign-in needed`, stop and ask Collab to run `job.sh colab usage` through the terminal tool; the user opens the printed URL and pastes the code once.
SSH uses `~/.ssh/agent`, which must have no passphrase; set `COLAB_SSH_KEY` to use another key.
Local state, including the `colab exec` log, lives under `${XDG_STATE_HOME:-~/.local/state}/colab-job/NAME/`.

`job.sh smoke` checks the whole path on a T4 for at most about 0.2 units: GPU access, a log that keeps advancing after the local `colab exec` dies, a `--src` and `fetch` round trip, and self-release.
It exits non-zero and names each failed check.
