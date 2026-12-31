"""Run using the same Python 3.11+ interpreter as Songe (tomllib)."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('songe_binding', Path(__file__).resolve().parents[1] / 'lib/songe-binding.py')
binding = importlib.util.module_from_spec(spec)
spec.loader.exec_module(binding)


class BindingTests(unittest.TestCase):
    def test_exact_external_binding_and_mismatch_rejection(self):
        original = {'base_identifier': 'hauhau/qwen3.6-35b-a3b', 'public_model': 'songe/qwen3.6-35b-a3b',
                    'upstream_url': 'http://127.0.0.1:11571/v1', 'model': '',
                    'upstream': 'vllm', 'server_command': [],
                    'server_owned': False, 'replace_loaded_model': False}
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'config.toml'
            def write(data):
                import json
                path.write_text('\n'.join(key+' = '+json.dumps(value) for key, value in data.items()))
            write(original)
            args = [path, original['base_identifier'], 'http://127.0.0.1:11571', original['public_model']]
            binding.check(*args)
            for key, value in [('base_identifier', 'other/model'), ('public_model', 'songe/other'),
                               ('upstream_url', 'http://127.0.0.1:11572/v1'), ('model', '/different/weights'),
                               ('server_owned', True), ('replace_loaded_model', True),
                               ('server_command', ['mlx_lm.server']), ('upstream', 'mlx')]:
                with self.subTest(field=key):
                    write(original | {key: value})
                    with self.assertRaises(ValueError): binding.check(*args)

    def test_active_model_version_must_be_base(self):
        alias = 'songe/qwen3.6-35b-a3b'
        for version in [None, {'kind': 'base', 'id': 'base-hash'}, {'id': 'base'}]:
            binding.check_version({'models': [{'id': alias, 'version': version}]}, alias)
        for version in [{'kind': 'mlx-adapter', 'id': 'trained'}, {'kind': 'base', 'adapter': '/adapter'}, 'base', {}]:
            with self.subTest(version=version):
                with self.assertRaises(ValueError): binding.check_version({'models': [{'id': alias, 'version': version}]}, alias)
        with self.assertRaises(ValueError): binding.check_version({'models': [{'id': 'other', 'version': None}]}, alias)
        with self.assertRaises(ValueError): binding.check_version({'models': [{'id': alias}]}, alias)
        with self.assertRaises(ValueError): binding.check_version({'models': [
            {'id': alias, 'version': None}, {'id': alias, 'version': {'kind': 'mlx-adapter'}}]}, alias)
        with self.assertRaises(ValueError): binding.check_version({'models': [{'id': alias, 'version': None}] * 2049}, alias)


if __name__ == '__main__': unittest.main()
