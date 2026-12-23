#!/usr/bin/env bash
set -euo pipefail

PIN=0.8.1
uvx=(uvx -q --from "google-colab-cli==$PIN")
key=${COLAB_SSH_KEY:-$HOME/.ssh/agent}
root=${XDG_STATE_HOME:-$HOME/.local/state}/colab-job
self=${BASH_SOURCE[0]}
runtimes=$(dirname -- "$self")/runtimes.py
project=${XDG_CONFIG_HOME:-$HOME/.config}/colab-job/project
tmp=''
child=''
undo=''
newpid=''
starting=''
reply=''

usage() {
  cat <<'EOF'
usage: job.sh colab ARGS...
       job.sh setup [PROJECT_ID]
       job.sh start NAME --gpu GPU --hours H [--high-mem] [--ram GB] [--src DIR] [--grace MIN] [--env NAME]... -- CMD...
       job.sh adopt NAME ENDPOINT --gpu GPU --hours H [--ram GB] [--src DIR] [--grace MIN] [--env NAME]... -- CMD...
       job.sh wait NAME
       job.sh status NAME
       job.sh logs NAME [-n N]
       job.sh fetch NAME REMOTE_PATH LOCAL_DIR
       job.sh stop NAME
       job.sh settle
       job.sh smoke
EOF
}

die() {
  echo "job.sh: $*" >&2
  exit 1
}

finish() {
  trap '' INT TERM HUP
  if [[ -n $undo ]]; then
    "$undo" || true
  fi
  [[ -z $tmp ]] || rm -rf -- "$tmp"
}

interrupt() {
  trap '' INT TERM HUP
  echo "job.sh: interrupted" >&2
  if [[ -n $child ]]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  exit "$1"
}

nap() {
  sleep "$1" &
  child=$!
  wait "$child"
  child=''
}

cli() {
  local limit=$1 err rc=0
  shift
  err=$(mktemp -p "$tmp")
  timeout -k 10 "$limit" "${uvx[@]}" colab "$@" <&0 2>"$err" &
  child=$!
  wait "$child" || rc=$?
  child=''
  cat -- "$err" >&2
  if grep -q 'To authorize colab-cli' "$err"; then
    echo "job.sh: Colab sign-in needed; run '$self colab usage' in a terminal and paste the code" >&2
  elif ((rc == 124 || rc == 137)); then
    echo "job.sh: colab $1 timed out after $limit s" >&2
  fi
  rm -f -- "$err"
  return "$rc"
}

capture() {
  local out rc=0
  out=$(mktemp -p "$tmp")
  "$@" >"$out" || rc=$?
  reply=$(<"$out")
  rm -f -- "$out"
  return "$rc"
}

colab() { cli 300 "$@" </dev/null; }

remote() { cli 120 ssh -s "$1" -i "$key" -- "$2" </dev/null; }

listed() { awk -v p="[$1] " 'index($0, p) == 1 && / \| Hardware: / {f = 1} END {exit !f}'; }

running() { [[ -n $1 ]] && awk -v p="] $1 | Hardware: " 'index($0, p) {f = 1} END {exit !f}'; }

gone() {
  local endpoint
  endpoint=$(get "$1" endpoint)
  capture colab sessions || return 2
  ! listed "$1" <<<"$reply" || return 1
  running "$endpoint" <<<"$reply" || return 0
  "${uvx[@]}" python "$runtimes" track "$root/$1" </dev/null || true
  return 1
}

units() {
  capture colab usage || return 1
  awk '/^Current balance:/ {b = $3}
    /^Usage rate:/ {sub("/hr", "", $3); r = $3}
    /^Active assignments:/ {n = $3}
    END {if (b == "" || r == "" || n == "") exit 1; print b, r, n}' <<<"$reply"
}

report() {
  local b r n
  if ! capture units; then
    echo "balance unknown: colab usage failed"
    return
  fi
  read -r b r n <<<"$reply"
  echo "balance $b units (debited with a lag), rate $r/hr, active VMs $n"
}

# colab usage debits the balance many minutes late, so units come from the launch rate times VM time.
estimate() {
  local rate assigned
  rate=$(get "$1" rate)
  assigned=$(get "$1" assigned)
  if [[ -z $rate || -z $assigned ]]; then
    echo "units used: unknown (no rate was recorded at launch)"
    return
  fi
  awk -v r="$rate" -v a="$assigned" -v l="$(get "$1" launched)" -v h="$(get "$1" hours)" \
    -v g="$(get "$1" grace)" -v n="$(get "$1" vms)" -v gone="${2:-}" -v now="$(date +%s)" 'BEGIN {
    e = now - a
    label = gone ? "upper bound" : "estimate"
    if (l != "" && e > l + h * 3600 + g * 60 - a) {
      e = l + h * 3600 + g * 60 - a
      label = "upper bound, capped at the deadline"
    }
    note = n > 1 ? sprintf("; the rate covers %d active VMs", n) : ""
    printf "VM time %d min; units used ~%.2f (%s: %s/hr x VM time%s)\n", e / 60, r * e / 3600, label, r, note
  }'
}

get() { awk -F= -v k="$2" '$1 == k {v = $2} END {print v}' "$root/$1/job.env" 2>/dev/null || true; }

settings() {
  local path=$HOME/.config/colab-cli/settings.json
  grep -qs '"enable_update_check": *false' "$path" && return
  python3 - "$path" <<'PY'
import json
import os
import sys
import tempfile

path = sys.argv[1]
try:
    with open(path) as f:
        text = f.read()
except FileNotFoundError:
    text = ''
s = json.loads(text) if text.strip() else {}
s['enable_update_check'] = False
os.makedirs(os.path.dirname(path), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix='.settings.')
with os.fdopen(fd, 'w') as f:
    json.dump(s, f, indent=2)
os.replace(tmp, path)
PY
}

cell() {
  local hours=$1 grace=$2
  shift 2
  python3 -c 'import sys; print("argv =", repr(sys.argv[1:]))' "$@"
  printf "cap = float('%s') * 3600\ngrace = float('%s') * 60\n" "$hours" "$grace"
  cat <<'PY'
import json
import os
import signal
import subprocess
import time

job = '/content/job'
proc = None
code = 1
try:
    try:
        os.makedirs(job, exist_ok=True)
        src = os.path.join(job, 'src')
        secrets = os.path.join(job, 'env.json')
        extra = {}
        try:
            if os.path.exists(secrets):
                with open(secrets) as f:
                    extra = json.load(f)
        finally:
            try:
                os.remove(secrets)
            except FileNotFoundError:
                pass
        with open(os.path.join(job, 'log'), 'ab', buffering=0) as log:
            try:
                proc = subprocess.Popen(
                    argv,
                    cwd=src if os.path.isdir(src) else job,
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                    env={**os.environ, **extra, 'PYTHONUNBUFFERED': '1'},
                )
            except OSError as e:
                code = 127
                log.write(f'job: {e}\n'.encode())
            else:
                del extra
                print('job: launched', flush=True)
                try:
                    code = proc.wait(timeout=cap)
                except subprocess.TimeoutExpired:
                    code = 124
                    log.write(b'job: hour cap reached\n')
    finally:
        if proc and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=60)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
        if code < 0:
            code = 128 - code
        try:
            with open(os.path.join(job, 'exit.tmp'), 'w') as f:
                f.write(f'{code}\n')
            os.replace(os.path.join(job, 'exit.tmp'), os.path.join(job, 'exit'))
        except OSError as e:
            print(f'job: cannot write the exit code: {e}', flush=True)
        print(f'job: exit {code}', flush=True)
        time.sleep(grace)
finally:
    print('job: releasing', flush=True)
    for attempt in range(5):
        try:
            from google.colab import runtime
            runtime.unassign()
            break
        except Exception as e:
            print(f'job: unassign failed: {e!r}', flush=True)
            time.sleep(10)
PY
}

quit() {
  local pid cmd i
  pid=$(get "$1" exec)
  [[ -n $pid ]] || return 1
  cmd=$(tr '\0' ' ' 2>/dev/null </proc/"$pid"/cmdline) || return 1
  [[ $cmd == *"$root/$1/cell.py"* ]] || return 1
  kill -- -"$pid" 2>/dev/null || return 1
  for ((i = 0; i < 20; i++)); do
    kill -0 -- -"$pid" 2>/dev/null || return 0
    sleep 0.5
  done
  kill -KILL -- -"$pid" 2>/dev/null || true
}

abort() {
  if [[ -n $newpid ]]; then
    kill -- -"$newpid" 2>/dev/null || true
    wait "$newpid" 2>/dev/null || true
  fi
  echo "job.sh: start failed; releasing $starting" >&2
  cmd_stop "$starting" || echo "job.sh: release failed; run '$self stop $starting'" >&2
}

cmd_setup() {
  (($# <= 1)) || die "usage: setup [PROJECT_ID]"
  "${uvx[@]}" python "$runtimes" setup "$project" "$@"
}

cmd_settle() {
  local quota=''
  [[ ! -s $project ]] || quota=$(<"$project")
  "${uvx[@]}" python "$runtimes" settle "$quota" </dev/null
}

cmd_start() { launch start "$1" '' "${@:2}"; }

cmd_adopt() {
  [[ ${2:-} =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "adopt: ENDPOINT is missing; find it with '$self colab sessions'"
  launch adopt "$@"
}

launch() {
  local how=$1 name=$2 endpoint=$3 gpu='' hours='' grace=15 src='' high='' ram='' envs=() dir b r n i pid v rc=0
  shift 3
  while (($#)); do
    case $1 in
      --gpu) gpu=${2?--gpu needs a value}; shift 2 ;;
      --hours) hours=${2?--hours needs a value}; shift 2 ;;
      --grace) grace=${2?--grace needs a value}; shift 2 ;;
      --src) src=${2?--src needs a value}; shift 2 ;;
      --env) envs+=("${2?--env needs a NAME}"); shift 2 ;;
      --high-mem) high=high; shift ;;
      --ram) ram=${2?--ram needs a value}; shift 2 ;;
      --) shift; break ;;
      *) die "$how: unknown option $1" ;;
    esac
  done
  [[ $gpu =~ ^(T4|L4|G4|A100|H100|CPU)$ ]] || die "$how: --gpu takes T4, L4, G4, A100, H100, or CPU"
  [[ $how == start || -z $high ]] || die "adopt: --high-mem only applies to start"
  [[ $hours =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "$how: --hours takes a positive number"
  awk -v h="$hours" 'BEGIN {exit !(h > 0)}' || die "$how: --hours takes a positive number"
  [[ $grace =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "$how: --grace takes minutes"
  [[ $ram =~ ^[0-9]*$ ]] || die "$how: --ram takes whole GB"
  [[ -z $src || -d $src ]] || die "$how: --src $src is not a directory"
  (($#)) || die "$how: CMD is missing after --"
  for v in "${envs[@]}"; do
    [[ $v =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "$how: --env $v is not a variable name"
    [[ -n $(printenv -- "$v") ]] || die "$how: --env $v is not exported or is empty"
  done
  [[ -f $key ]] || die "$how: ssh key $key is missing; set COLAB_SSH_KEY"
  ssh-keygen -y -P '' -f "$key" </dev/null >/dev/null 2>&1 ||
    die "$how: ssh key $key needs a passphrase or is unreadable; set COLAB_SSH_KEY to a key without one"
  dir=$root/$name
  if [[ $how == start && ! -s $project ]]; then
    echo "job.sh: rejected: Colab's public API is not set up; run '$self setup' in a terminal" >&2
    exit 78
  fi
  [[ ! -e $dir ]] || die "$how: $name is taken; pick another name, or run '$self stop $name' if that job is yours"

  gone "$name" || die "$how: a Colab session named $name is active, or sessions could not be listed"
  capture units || die "$how: cannot read the compute-unit balance"
  read -r b r n <<<"$reply"
  awk -v b="$b" 'BEGIN {exit !(b > 0)}' || die "$how: balance is $b units; jobs need a positive balance"
  mkdir -p -- "$root"
  mkdir -- "$dir" 2>/dev/null || die "$how: $name is taken; pick another name, or run '$self stop $name' if that job is yours"
  printf 't0=%s\ngpu=%s\nhours=%s\ngrace=%s\n' "$(date +%s)" "$gpu" "$hours" "$grace" >"$dir/job.env"
  cell "$hours" "$grace" "$@" >"$dir/cell.py"
  python3 -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' "$dir/cell.py" ||
    die "$how: the generated cell does not compile; run '$self stop $name'"

  starting=$name
  undo=abort
  if [[ $how == start ]]; then
    echo "[colab] Creating session '$name'..."
    setsid "${uvx[@]}" python "$runtimes" request "$dir" "$(<"$project")" "$gpu" "$high" </dev/null &
  else
    echo "[colab] Adopting $endpoint as '$name'..."
    setsid "${uvx[@]}" python "$runtimes" adopt "$dir" "$endpoint" "$gpu" </dev/null &
  fi
  newpid=$!
  wait "$newpid" || rc=$?
  newpid=''
  case $rc in
    0) ;;
    69 | 75 | 77 | 78)
      undo=''
      rm -rf -- "$dir"
      ((rc == 69)) || echo "job.sh: '$self settle' confirms that no late machine appeared" >&2
      exit "$rc"
      ;;
    *) exit 1 ;;
  esac
  echo "assigned=$(date +%s)" >>"$dir/job.env"

  if [[ -n $ram ]]; then
    for i in 1 2 3; do
      capture remote "$name" "awk '/^MemTotal/ {print int(\$2 / 1048576)}' /proc/meminfo" && [[ $reply =~ ^[0-9]+$ ]] && break
      ((i < 3)) || die "$how: cannot read the machine's memory"
      nap "$((i * 5))"
    done
    if ((reply < ram)); then
      echo "job.sh: too small: the machine has $reply GB of memory and the job needs $ram" >&2
      exit 76
    fi
  fi

  if [[ -n $src ]]; then
    echo "pushing $src to /content/job/src"
    tar -C "$src" -czf "$tmp/src.tgz" .
    local digest
    digest=$(sha256sum <"$tmp/src.tgz")
    digest=${digest%% *}
    for i in 1 2 3; do
      if capture cli 120 ssh -s "$name" -i "$key" -- "
        set -e
        mkdir -p /content/job
        cd /content/job
        cat > upload-$i.tgz
        echo '$digest  upload-$i.tgz' | sha256sum -c -
        if [ ! -f src/.complete-$digest ]; then
          mkdir stage-$i
          tar -xzf upload-$i.tgz --no-same-owner -C stage-$i
          touch stage-$i/.complete-$digest
          mv -T stage-$i src
        fi
        echo 'uploaded $digest'
      " <"$tmp/src.tgz" && grep -Fxq "uploaded $digest" <<<"$reply"; then
        echo "job.sh: upload complete"
        break
      fi
      ((i < 3)) || die "$how: upload failed after three tries"
      echo "job.sh: upload attempt $i failed; retrying on $name" >&2
      nap "$((i * 5))"
    done
  fi

  if ((${#envs[@]})); then
    echo "sending ${envs[*]} to /content/job/env.json"
    cli 120 ssh -s "$name" -i "$key" -- 'umask 077 && mkdir -p /content/job && cat >/content/job/env.json' \
      < <(python3 -c 'import json, os, sys; print(json.dumps({k: os.environ[k] for k in sys.argv[1:]}))' "${envs[@]}")
  fi

  : >"$dir/exec.log"
  setsid "${uvx[@]}" colab exec -s "$name" --timeout 0 -f "$dir/cell.py" </dev/null >"$dir/exec.log" 2>&1 &
  pid=$!
  echo "exec=$pid" >>"$dir/job.env"
  for ((i = 0; i < 60; i++)); do
    grep -q '^job: launched' "$dir/exec.log" && break
    if grep -q '^job: exit' "$dir/exec.log"; then
      grep '^job: ' "$dir/exec.log" >&2
      die "$how: the cell failed before CMD launched"
    fi
    kill -0 "$pid" 2>/dev/null || die "$how: colab exec ended before the cell launched; see $dir/exec.log"
    nap 5
  done
  grep -q '^job: launched' "$dir/exec.log" || die "$how: the cell did not launch within 5 minutes"
  r='' n=''
  if capture units; then
    read -r _ r n <<<"$reply"
  fi
  printf 'launched=%s\nrate=%s\nvms=%s\n' "$(date +%s)" "$r" "$n" >>"$dir/job.env"

  cat <<EOF
started $name on $gpu: cap $hours h, then $grace min grace before the VM releases itself
  $self wait $name      # run in the background; exits with CMD's status
  $self status $name
  $self logs $name -n 50
  $self fetch $name /content/job/PATH LOCAL_DIR
  $self stop $name      # releases the VM and clears local state
EOF
  undo=''
}

cmd_wait() {
  (($# == 1)) || die "usage: wait NAME"
  local t0 code deadline misses=0
  t0=$(get "$1" t0)
  [[ -n $t0 ]] || die "wait: no local state for $1"
  deadline=$(awk -v t="$t0" -v h="$(get "$1" hours)" -v g="$(get "$1" grace)" 'BEGIN {printf "%d", t + h * 3600 + g * 60 + 600}')
  echo "waiting for $1 until $(date -d "@$deadline" '+%F %R') at most (polling every 30 s)"
  while (($(date +%s) < deadline)); do
    if capture remote "$1" 'cat /content/job/exit 2>/dev/null; true'; then
      misses=0
      code=$reply
      if [[ $code =~ ^[0-9]+$ ]]; then
        echo "job $1: exit $code"
        return "$code"
      fi
    elif gone "$1"; then
      echo "job $1: the VM is gone and no exit code was read" >&2
      grep '^job: ' "$root/$1/exec.log" 2>/dev/null >&2 || true
      return 1
    elif ((++misses >= 10)); then
      die "wait: lost contact with $1 after 10 tries"
    fi
    nap 30
  done
  die "wait: no exit code from $1 by start + cap + grace + 10 min; check '$self status $1', then stop it"
}

cmd_status() {
  (($# == 1)) || die "usage: status NAME"
  local t0 released=''
  t0=$(get "$1" t0)
  [[ -n $t0 ]] || die "status: no local state for $1"
  echo "job $1 on $(get "$1" gpu): started $(date -d "@$t0" '+%F %R'), $((($(date +%s) - t0) / 60)) min ago; cap $(get "$1" hours) h + $(get "$1" grace) min grace"
  if capture remote "$1" 'if [ -f /content/job/exit ]; then printf "job: exited "; cat /content/job/exit; elif [ -f /content/job/log ]; then echo "job: running"; else echo "job: not launched"; fi; tail -n 5 /content/job/log 2>/dev/null; true'; then
    printf '%s\n' "$reply"
  elif gone "$1"; then
    echo "VM: released"
    released=1
  else
    echo "VM: unreachable over ssh"
  fi
  estimate "$1" "$released"
  report
}

cmd_logs() {
  local n=50
  if (($# == 3)) && [[ $2 == -n && $3 =~ ^[0-9]+$ ]]; then
    n=$3
  elif (($# != 1)); then
    die "usage: logs NAME [-n N]"
  fi
  remote "$1" "tail -n $n /content/job/log"
}

cmd_fetch() {
  (($# == 3)) || die "usage: fetch NAME REMOTE_PATH LOCAL_DIR"
  local fd untar rc=0
  mkdir -p -- "$3"
  exec {fd}> >(tar -xzf - -C "$3")
  untar=$!
  cli 14400 ssh -s "$1" -i "$key" -- tar -C "$(dirname -- "$2")" -czf - -- "$(basename -- "$2")" </dev/null >&"$fd" || rc=$?
  exec {fd}>&-
  if ! wait "$untar"; then
    ((rc)) || rc=1
  fi
  if ((rc)); then
    gone "$1" || true
    return "$rc"
  fi
  echo "fetched $2 into $3"
}

cmd_stop() {
  (($# == 1)) || die "usage: stop NAME"
  local endpoint i
  if [[ ! -d $root/$1 ]]; then
    echo "$1: no job by this name was started here; nothing was stopped"
    return
  fi
  quit "$1" || true
  endpoint=$(get "$1" endpoint)
  if [[ -n $(get "$1" runtime) ]]; then
    "${uvx[@]}" python "$runtimes" release "$root/$1" "$(<"$project")" </dev/null || return 1
    estimate "$1"
  else
    capture colab sessions || return 1
    if running "$endpoint" <<<"$reply"; then
      colab stop -s "$endpoint" || return 1
      estimate "$1"
    else
      echo "$1: no live VM"
      estimate "$1" released
    fi
  fi
  for ((i = 0; ; i++)); do
    if capture colab sessions && ! running "$endpoint" <<<"$reply"; then
      break
    fi
    if ((i == 6)); then
      echo "job.sh: $endpoint is still listed, or the list could not be read" >&2
      return 1
    fi
    nap 10
  done
  if listed '?' <<<"$reply"; then
    echo "job.sh: warning: colab sessions lists a VM with no local name; job.sh cannot release it" >&2
  fi
  report
  rm -rf -- "${root:?}/$1"
}

unsmoke() { cmd_stop smoke; }

cmd_smoke() {
  local i a b code=0 released='' failed=() src=$tmp/src
  mkdir -- "$src"
  head -c 1048576 /dev/urandom >"$src/rand.bin"
  cmd_start smoke --gpu CPU --hours 0.1 --grace 1 --src "$src" -- \
    bash -c 'for i in {1..90}; do echo "step $i"; sleep 1; done'
  undo=unsmoke

  quit smoke || failed+=("local exec was running")
  capture cmd_logs smoke -n 1000 || true
  a=$(grep -c '^step ' <<<"$reply" || true)
  nap 20
  capture cmd_logs smoke -n 1000 || true
  b=$(grep -c '^step ' <<<"$reply" || true)
  ((b > a)) || failed+=("log advances after the local exec dies ($a -> $b steps)")

  cmd_fetch smoke /content/job/src/rand.bin "$tmp/out" || true
  [[ $(sha256sum <"$src/rand.bin") == "$(sha256sum <"$tmp/out/rand.bin")" ]] ||
    failed+=("--src and fetch sha256 round trip")

  cmd_wait smoke || code=$?
  ((code == 0)) || failed+=("job exit status $code")
  for ((i = 0; i < 30; i++)); do
    if gone smoke; then
      released=1
      break
    fi
    nap 10
  done
  [[ -n $released ]] || failed+=("self-release")

  trap '' INT TERM HUP
  undo=''
  cmd_stop smoke || failed+=("stop")
  if ((${#failed[@]})); then
    printf 'smoke: FAIL %s\n' "${failed[@]}" >&2
    return 1
  fi
  echo "smoke: all checks passed"
}

main() {
  (($#)) || {
    usage >&2
    exit 2
  }
  local sub=$1
  shift
  case $sub in
    colab)
      settings
      exec "${uvx[@]}" colab "$@"
      ;;
    -h | --help | help)
      usage
      return
      ;;
    setup) ;;
    smoke)
      (($# == 0)) || die "usage: smoke"
      ;;
    settle)
      (($# == 0)) || die "usage: settle"
      ;;
    start | adopt | wait | status | logs | fetch | stop)
      [[ ${1:-} =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "$sub: NAME must match [A-Za-z0-9][A-Za-z0-9_.-]*"
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
  tmp=$(mktemp -d)
  trap finish EXIT
  trap 'interrupt 130' INT
  trap 'interrupt 143' TERM
  trap 'interrupt 129' HUP
  settings
  "cmd_$sub" "$@"
}

main "$@"
