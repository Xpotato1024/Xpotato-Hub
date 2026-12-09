import os
import sys


def require_hosted_linux():
    if not (
        sys.platform == "linux"
        and os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
        and os.environ.get("RUNNER_OS") == "Linux"
    ):
        raise SystemExit("peercred fixture requires GitHub-hosted Linux")


def main():
    require_hosted_linux()

    import pwd
    import re
    import socket
    import stat
    import struct
    import subprocess

    if len(sys.argv) != 3:
        raise SystemExit("expected a fixture root and nobody UID")

    root, uid_arg = sys.argv[1:]
    if not re.fullmatch(r"/tmp/hub-owner\.[A-Za-z0-9]{10}", root):
        raise SystemExit("invalid fixture root")
    if not re.fullmatch(r"[1-9][0-9]{0,9}", uid_arg):
        raise SystemExit("invalid nobody UID")

    designated_uid = os.getuid()
    nobody_uid = int(uid_arg)
    if designated_uid == 0 or os.geteuid() != designated_uid:
        raise SystemExit("fixture must run as the unprivileged runner")
    if nobody_uid == designated_uid or pwd.getpwnam("nobody").pw_uid != nobody_uid:
        raise SystemExit("expected the distinct nobody UID")

    root_info = os.lstat(root)
    if (
        os.path.realpath(root) != root
        or not stat.S_ISDIR(root_info.st_mode)
        or root_info.st_uid != designated_uid
        or stat.S_IMODE(root_info.st_mode) != 0o711
    ):
        raise SystemExit("fixture root must be a runner-owned 0711 directory")

    path = os.path.join(root, "peer.sock")
    ucred = struct.Struct("=iII")  # Linux pid_t, uid_t, gid_t
    client_code = """
import os
import socket
import sys

expected_uid = int(sys.argv[2])
if os.getuid() != expected_uid or os.geteuid() != expected_uid:
    raise SystemExit(1)

with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.settimeout(3)
    client.connect(sys.argv[1])
"""

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.settimeout(5)
        # bind fails if the pathname already exists. Cleanup starts only
        # after a successful bind.
        listener.bind(path)
        bound = os.lstat(path)
        try:
            # Both clients must reach accept() so the UID rule is exercised.
            os.chmod(path, 0o622)
            listener.listen(2)

            for label, expected_uid, prefix, expected_allowed in (
                ("designated", designated_uid, [], True),
                ("nobody", nobody_uid, ["/usr/bin/sudo", "-n", "-u", "nobody", "--"], False),
            ):
                command = prefix + [
                    "/usr/bin/python3", "-I", "-B", "-S", "-c", client_code,
                    path, str(expected_uid),
                ]
                try:
                    subprocess.run(
                        command,
                        cwd="/",
                        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=8,
                        check=True,
                    )
                except (OSError, subprocess.SubprocessError):
                    raise SystemExit(f"{label} client failed or timed out") from None

                try:
                    peer, _ = listener.accept()
                    with peer:
                        raw = peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, ucred.size)
                        _, peer_uid, _ = ucred.unpack(raw)
                except (OSError, struct.error):
                    raise SystemExit(f"{label} peer credential check failed") from None

                if peer_uid != expected_uid:
                    raise SystemExit(f"{label} peer UID mismatch")
                if (peer_uid == designated_uid) != expected_allowed:
                    raise SystemExit(f"{label} peer admission decision mismatch")
        finally:
            current = os.lstat(path)
            if (
                not stat.S_ISSOCK(current.st_mode)
                or current.st_uid != designated_uid
                or (current.st_dev, current.st_ino) != (bound.st_dev, bound.st_ino)
            ):
                raise SystemExit("fixture socket changed before cleanup")
            os.unlink(path)

    print("peercred fixture passed")


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError):
        raise SystemExit("peercred fixture setup or cleanup failed") from None
