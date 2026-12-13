"""Run Nx incremental checks on Modal."""

import os
from pathlib import Path
import subprocess

import modal


ROOT = Path(__file__).resolve().parent.parent
WORKSPACE = "/workspace"
app = modal.App("pi-persistent-ci")
NX = ".nx/installation/node_modules/.bin/nx"
NX_TARGETS = ("check-unit", "check-integration", "check-package", "check-dispatcher")


def base_image():
    return (
        modal.Image.from_registry("node:lts-bookworm-slim", add_python="3.11")
        .env({
            "CI": "true",
            "PI_OFFLINE": "1",
            "NPM_CONFIG_REGISTRY": "https://registry.npmjs.org/",
        })
        .workdir(WORKSPACE)
    )


def add_test_sources(image):
    # No checkout metadata, locally installed dependencies, or credentials.
    for path in ("package.json", "tsconfig.json", "LICENSE", "README.md", "TESTING.md", "ci/modal_ci.py", "ci/test_modal_ci.py"):
        image = image.add_local_file(ROOT / path, f"{WORKSPACE}/{path}")
    image = image.add_local_dir(ROOT / "extensions", f"{WORKSPACE}/extensions", ignore=["index.js", "dist"])
    for path in ("skills", "scripts", "test"):
        image = image.add_local_dir(ROOT / path, f"{WORKSPACE}/{path}")
    return image


def make_incremental_image():
    image = base_image().env({"NX_DAEMON": "false", "NX_NO_CLOUD": "true"})
    # Modal re-imports this module inside the container; only the dispatcher
    # has the checkout. Cache the Python SDK layer, not the floating Nx install.
    if not modal.is_local():
        return image
    path = "ci/requirements.txt"
    image = image.add_local_file(ROOT / path, f"{WORKSPACE}/{path}", copy=True)
    image = image.run_commands("python -m pip install -r ci/requirements.txt")
    for path in ("nx.json", "project.json", ".gitignore", "ci/nx/package.json", "ci/nx/install.sh",
                 "ci/nx/affected.test.mjs", ".github/workflows/incremental-ci.yml"):
        image = image.add_local_file(ROOT / path, f"{WORKSPACE}/{path}")
    return add_test_sources(image)


def changed_files(base):
    """Return checkout-relative paths, or None if a full run is required."""
    if not base or base.startswith("-") or subprocess.run(
        ["git", "merge-base", "--is-ancestor", base, "HEAD"], cwd=ROOT,
        stderr=subprocess.DEVNULL,
    ).returncode != 0:
        return None
    # Report a rename as a deletion and an addition, so both targets can match.
    diff = subprocess.run(
        ["git", "diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
        cwd=ROOT, check=True, stdout=subprocess.PIPE,
    ).stdout
    try:
        files = diff.decode("utf-8").split("\0")[:-1]
    except UnicodeDecodeError:
        return None
    # A newline inside a path cannot be encoded for Nx's one-path-per-line input.
    return None if any("\n" in path for path in files) else files


@app.function(image=make_incremental_image(), cpu=1, memory=2048, timeout=600, retries=0)
def incremental(files: list[str] | None):
    run_nx(files, WORKSPACE)


def run_nx(files, cwd):
    # Resolve the Nx version range in each worker, even when Modal reuses the image.
    subprocess.run(["sh", "ci/nx/install.sh"], cwd=cwd, check=True)
    if files is None or any("\n" in path for path in files):
        print("Running all Nx targets.", flush=True)
        command = [NX, "run-many"]
        paths = None
    else:
        print(f"Selecting Nx targets from {len(files)} changed path(s).", flush=True)
        command = [NX, "affected", "--stdin"]
        paths = "\n".join(files)
    subprocess.run(
        [*command, "-t", *NX_TARGETS, "--parallel=1", "--outputStyle=static", "--skip-nx-cache"],
        cwd=cwd, check=True, input=paths, encoding="utf-8",
    )


@app.local_entrypoint()
def run_incremental(base: str = "", mode: str = "incremental"):
    if mode == "total":
        incremental.remote(None)
        return
    if mode != "incremental":
        raise ValueError("mode must be incremental or total")
    files = changed_files(base)
    if files == []:
        print("No changed files since the baseline; nothing to dispatch.", flush=True)
        return
    if files is None:
        print("No usable baseline; falling back to all Nx targets.", flush=True)
    incremental.remote(files)


def run_local(base):
    files = changed_files(base)
    if files != []:
        run_nx(files, ROOT)


if __name__ == "__main__":
    run_local(os.environ.get("NX_BASELINE", ""))
