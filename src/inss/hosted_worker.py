"""Isolated login worker. Its private stdout pipe is consumed only by the service."""
import json
import sys

import requests

from auth.govbr import AuthError
from .http_login import login


def main():
    receipt = {}
    try:
        values = json.loads(sys.stdin.readline(16384))
        with requests.Session() as session:
            login(session, values['cpf'], values['password'], values['api_key'], receipt=receipt,
                  optimize_interactions=True, batch_captcha=True, oauth_code_only=True)
            oauth_code = receipt.pop('oauth_code', '')
            values.clear()
        if not isinstance(oauth_code, str) or not oauth_code:
            result = {'success': False, 'code': 'oauth_code_missing'}
        else:
            result = {'success': True, 'oauth_code': oauth_code, 'timing': receipt}
    except AuthError as error:
        result = {'success': False, 'code': error.code}
    except Exception:
        result = {'success': False, 'code': 'login_worker_error'}
    sys.stdout.write(json.dumps(result))
    sys.stdout.flush()


if __name__ == '__main__':
    main()
