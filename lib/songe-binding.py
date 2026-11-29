#!/usr/bin/env python3
"""Verify the explicit Songe → managed Splash binding without loading a model."""
import json
import pathlib
import sys
import tomllib
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import ProxyHandler, Request, build_opener


def check_version(state, public_model):
    rows = state.get('models')
    row = next((item for item in rows if isinstance(item, dict) and item.get('id') == public_model), None) if isinstance(rows, list) else None
    if row is None:
        raise ValueError('Songe active learner binding cannot be verified')
    version = row.get('version')
    if version is not None and (not isinstance(version, dict) or version.get('adapter')
                                or not (version.get('kind') == 'base'
                                        or version.get('id') == 'base' and version.get('kind') is None)):
        raise ValueError('Songe has a learned adapter active; the Splash serve-only binding cannot use it')


def check(path, model, upstream, public_model, songe_url=None):
    config = tomllib.loads(pathlib.Path(path).read_text())
    if config.get('upstream_url', '').rstrip('/') != upstream.rstrip('/') + '/v1':
        raise ValueError('Songe upstream does not match the selected Splash endpoint')
    if config.get('base_identifier') != model or config.get('public_model', model) != public_model:
        raise ValueError('Songe model identity does not match the selected Splash model')
    if config.get('server_owned', False) or config.get('replace_loaded_model', False):
        raise ValueError('Splash binding requires an externally managed Songe upstream')
    if config.get('upstream') != 'vllm' or config.get('server_command'):
        raise ValueError('Splash binding requires the generic external upstream without a server command')
    if config.get('model'):
        raise ValueError('Splash binding requires Songe serve-only mode; trained adapters need their own backend')
    if songe_url is not None:
        parsed = urlparse(songe_url)
        if parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or not parsed.port or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
            raise ValueError('Songe state check requires an uncredentialed HTTP loopback origin')
        try:
            with build_opener(ProxyHandler({})).open(Request(songe_url + '/api/state?view=cycle'), timeout=5) as response:
                raw = response.read(2 * 1024 * 1024 + 1)
            if len(raw) > 2 * 1024 * 1024:
                raise ValueError('Songe state exceeded its metadata limit')
            check_version(json.loads(raw), public_model)
        except HTTPError as error:
            if error.code != 404:
                raise ValueError('Songe active version metadata is unavailable') from None
        except (URLError, OSError):
            raise ValueError('Songe active version metadata is unavailable') from None


if __name__ == '__main__':
    try:
        check(*sys.argv[1:])
    except (ValueError, OSError, TypeError) as error:
        print('Songe: ' + str(error), file=sys.stderr)
        raise SystemExit(1)
    print(json.dumps({'binding_verified': True}))
