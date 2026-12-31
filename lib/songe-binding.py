"""Verify explicit serve-only Songe → Splash configuration and learner data.

The launcher reads loopback metadata with its shared bounded HTTP client.
This checker only parses local TOML and the exact resolved learner snapshot.
"""
import json
import pathlib
import sys
import tomllib

MAX_BYTES = 2 * 1024 * 1024


def check_version(state, public_model):
    rows = state.get('models') if isinstance(state, dict) else None
    if not isinstance(rows, list) or len(rows) > 2048:
        raise ValueError('Songe active learner binding cannot be verified')
    matches = [row for row in rows if isinstance(row, dict) and row.get('id') == public_model]
    if len(matches) != 1 or 'version' not in matches[0]:
        raise ValueError('Songe active learner binding cannot be verified')
    version = matches[0]['version']
    if version is not None and (not isinstance(version, dict) or version.get('adapter')
                                or not (version.get('kind') == 'base'
                                        or version.get('id') == 'base' and version.get('kind') is None)):
        raise ValueError('Songe has a learned adapter active; the Splash serve-only binding cannot use it')


def check(path, model, upstream, public_model):
    with pathlib.Path(path).open('rb') as handle:
        raw = handle.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError('Songe configuration exceeded its metadata limit')
    config = tomllib.loads(raw.decode('utf-8'))
    configured_url = config.get('upstream_url')
    if not isinstance(configured_url, str) or configured_url.rstrip('/') != upstream.rstrip('/') + '/v1':
        raise ValueError('Songe upstream does not match the selected Splash endpoint')
    if config.get('base_identifier') != model or config.get('public_model', model) != public_model:
        raise ValueError('Songe model identity does not match the selected Splash model')
    if config.get('server_owned', False) is not False or config.get('replace_loaded_model', False) is not False:
        raise ValueError('Splash binding requires an externally managed Songe upstream')
    if config.get('upstream') != 'vllm' or config.get('server_command'):
        raise ValueError('Splash binding requires the generic external upstream without a server command')
    if config.get('model'):
        raise ValueError('Splash binding requires Songe serve-only mode; trained adapters need their own backend')


if __name__ == '__main__':
    try:
        if len(sys.argv) != 6 or sys.argv[5] != '--state-stdin':
            raise ValueError('Songe binding requires the resolved active learner snapshot')
        check(*sys.argv[1:5])
        raw = sys.stdin.buffer.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError('Songe active version exceeded its metadata limit')
        check_version(json.loads(raw.decode('utf-8')), sys.argv[4])
    except (ValueError, OSError, TypeError) as error:
        print('Songe: ' + str(error), file=sys.stderr)
        raise SystemExit(1)
    print(json.dumps({'binding_verified': True}))
