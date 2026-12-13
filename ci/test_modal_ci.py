"""Offline checks for Modal source uploads, commands, and failure propagation."""

import subprocess
import unittest
from unittest.mock import MagicMock, patch

import modal_ci as ci


class ModalCITests(unittest.TestCase):
    def test_source_upload_allowlist_and_latest_lts(self):
        image = MagicMock()
        for method in ("env", "workdir", "add_local_file", "add_local_dir"):
            getattr(image, method).return_value = image
        with patch.object(ci.modal.Image, "from_registry", return_value=image) as registry:
            self.assertIs(ci.add_test_sources(ci.base_image()), image)
        registry.assert_called_once_with("node:lts-bookworm-slim", add_python="3.11")
        self.assertEqual(image.env.call_args.args[0]["PI_OFFLINE"], "1")
        self.assertEqual([call.args for call in image.add_local_file.call_args_list], [
            (ci.ROOT / path, f"/workspace/{path}")
            for path in ("package.json", "tsconfig.json", "LICENSE", "README.md", "TESTING.md", "ci/modal_ci.py", "ci/test_modal_ci.py")
        ])
        self.assertEqual([(call.args, call.kwargs) for call in image.add_local_dir.call_args_list], [
            ((ci.ROOT / "extensions", "/workspace/extensions"), {"ignore": ["index.js", "dist"]}),
            *[((ci.ROOT / path, f"/workspace/{path}"), {}) for path in ("skills", "scripts", "test")],
        ])

    def test_remote_import_skips_local_uploads(self):
        image = MagicMock()
        image.env.return_value = image
        image.workdir.return_value = image
        with patch.object(ci.modal, "is_local", return_value=False):
            with patch.object(ci.modal.Image, "from_registry", return_value=image):
                self.assertIs(ci.make_incremental_image(), image)
        image.add_local_file.assert_not_called()
        image.add_local_dir.assert_not_called()


class IncrementalCITests(unittest.TestCase):
    def test_nx_install_inputs_do_not_enter_the_image_build_layer(self):
        image = MagicMock()
        for method in ("env", "add_local_file", "add_local_dir", "run_commands"):
            getattr(image, method).return_value = image
        with patch.object(ci, "base_image", return_value=image), patch.object(ci.modal, "is_local", return_value=True):
            ci.make_incremental_image()
        build = next(i for i, call in enumerate(image.mock_calls) if call[0] == "run_commands")
        self.assertEqual([call.args[0].relative_to(ci.ROOT).as_posix() for call in image.mock_calls[1:build]], [
            "ci/requirements.txt",
        ])
        self.assertTrue(all(call.kwargs == {"copy": True} for call in image.mock_calls[1:build]))
        self.assertTrue(all(not call.kwargs.get("copy") for call in image.mock_calls[build + 1:]))
        for path in ("ci/nx/package.json", "ci/nx/install.sh"):
            image.add_local_file.assert_any_call(ci.ROOT / path, f"{ci.WORKSPACE}/{path}")

    def test_missing_or_unusable_baseline_falls_back_to_full_run(self):
        with patch.object(ci.subprocess, "run") as run:
            self.assertIsNone(ci.changed_files(""))
            run.assert_not_called()
            run.return_value.returncode = 1
            self.assertIsNone(ci.changed_files("obsolete-sha"))
            run.assert_called_once()

    def test_reads_nul_separated_diff_including_both_rename_paths(self):
        with patch.object(ci.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0),
            subprocess.CompletedProcess([], 0, stdout=b"test/old.test.mjs\0test/integration/new test.test.mjs\0"),
        ]) as run:
            self.assertEqual(ci.changed_files("base"), ["test/old.test.mjs", "test/integration/new test.test.mjs"])
        self.assertEqual(run.call_args.args[0], [
            "git", "diff", "--name-only", "--no-renames", "-z", "base", "HEAD", "--",
        ])

        with patch.object(ci.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0),
            subprocess.CompletedProcess([], 0, stdout=b"test/old.test.mjs\0test/integration/new\nname.test.mjs\0"),
        ]):
            self.assertIsNone(ci.changed_files("base"))

    def test_dispatches_affected_or_all_and_skips_an_empty_diff(self):
        for files in (None, ["README.md"], []):
            with self.subTest(files=files), patch.object(ci, "changed_files", return_value=files), \
                    patch.object(ci, "incremental") as worker, patch("builtins.print"):
                ci.run_incremental("base")
                if files == []:
                    worker.remote.assert_not_called()
                else:
                    worker.remote.assert_called_once_with(files)

    def test_fork_pr_runs_in_checkout_without_dispatch(self):
        for files in (None, ["extensions/index.ts"], []):
            with self.subTest(files=files), patch.object(ci, "changed_files", return_value=files) as diff,                     patch.object(ci, "run_nx") as nx, patch.object(ci, "incremental") as worker:
                ci.run_local("base")
                diff.assert_called_once_with("base")
                worker.remote.assert_not_called()
                if files == []:
                    nx.assert_not_called()
                else:
                    nx.assert_called_once_with(files, ci.ROOT)

    def test_total_ignores_base_and_skips_the_git_diff(self):
        with patch.object(ci, "changed_files") as diff, patch.object(ci, "incremental") as worker:
            ci.run_incremental(base="unused-base", mode="total")
        diff.assert_not_called()
        worker.remote.assert_called_once_with(None)

    def test_invalid_mode_does_not_dispatch(self):
        with patch.object(ci, "incremental") as worker, self.assertRaisesRegex(ValueError, "mode must be"):
            ci.run_incremental(mode="invalid")
        worker.remote.assert_not_called()

    def test_worker_passes_paths_on_stdin_or_runs_all_targets(self):
        for files, args, stdin in (
            (None, ["run-many"], None),
            (["extensions/step\nname.ts"], ["run-many"], None),
            (["README.md", "test/my test.test.mjs"], ["affected", "--stdin"], "README.md\ntest/my test.test.mjs"),
        ):
            with self.subTest(files=files), patch.object(ci.subprocess, "run") as run, patch("builtins.print"):
                ci.incremental.local(files)
                self.assertEqual(run.call_count, 2)
                install = run.call_args_list[0]
                self.assertEqual(install.args[0], ["sh", "ci/nx/install.sh"])
                self.assertEqual(install.kwargs, {"cwd": ci.WORKSPACE, "check": True})
                run.assert_called_with(
                    [ci.NX, *args, "-t", *ci.NX_TARGETS, "--parallel=1", "--outputStyle=static", "--skip-nx-cache"],
                    cwd=ci.WORKSPACE, check=True, input=stdin, encoding="utf-8",
                )

    def test_install_or_nx_failure_propagates(self):
        for completed in (0, 1):
            results = [None] * completed + [subprocess.CalledProcessError(1, "check")]
            with self.subTest(completed=completed), patch.object(ci.subprocess, "run", side_effect=results) as run, \
                    patch("builtins.print"), self.assertRaises(subprocess.CalledProcessError):
                ci.incremental.local(["extensions/index.ts"])
            self.assertEqual(run.call_count, completed + 1)


if __name__ == "__main__":
    unittest.main()
