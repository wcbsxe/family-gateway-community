"""Build a clean local source tree from a pinned Git object and the family overlay."""
import argparse
import io
import os
import shutil
import subprocess
import tarfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("upstream", type=Path, help="local aistudio-api Git checkout")
parser.add_argument("--name", default="backend")
args = parser.parse_args()
if not args.name.isalnum():
    parser.error("use an alphanumeric build name")
target = root / ".build" / args.name
rev = (root / "backend.lock").read_text().strip()
git = ["git", "-C", str(args.upstream.resolve())]
if subprocess.check_output([*git, "rev-parse", rev + "^{commit}"]).decode().strip() != rev:
    parser.error("upstream revision mismatch")
target.mkdir(parents=True, exist_ok=False)
archive = subprocess.check_output([
    *git, "archive", "--format=tar", rev, "src", "web", "waa-signer", "tests",
    "pyproject.toml", "defaults", "requirements.txt", "main.py", "README.md", "config.yaml",
])
with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
    for item in tar:
        if not (item.isfile() or item.isdir()) or not (target/item.name).resolve().is_relative_to(target.resolve()):
            raise ValueError("unexpected archive entry")
        if item.isfile():
            path = target / item.name
            path.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(item) as src, path.open("xb") as dst:
                shutil.copyfileobj(src, dst)
            if item.mode & 0o111:
                path.chmod(0o755)
subprocess.run(["git", "apply", "--whitespace=nowarn", str(root/"patches/4e2c.patch")],
               cwd=target, check=True, env={**os.environ, "GIT_CEILING_DIRECTORIES": str(target.parent)})
shutil.copytree(root/"backend", target, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
print(target)
