"""Local ticket protocol smoke tests; only temporary fixtures, no network."""
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


BINARY = Path(sys.argv.pop(1)).resolve()
STORE = 'fixture'
ID = '00000000-0000-4000-8000-000000000001'
OTHER_ID = '00000000-0000-4000-8000-000000000002'
ITEM = dict(productId='cut', name='Corte prueba', quantity=1.0, pricePerUnit=10000.0, unitType='weight')
CATALOG = dict(storeId=STORE, categories=[dict(id='cat', label='Vacuno', products=[
    dict(id='cut', name=ITEM['name'], pricePerUnit=10000.0, unitType='weight')])])


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


class LocalTender(unittest.TestCase):
    def setUp(self):
        scratch = self.enterContext(TemporaryDirectory(prefix='caja-tender-'))
        self.root = Path(scratch)
        (self.root / 'catalog.json').write_text(encode(CATALOG), encoding='utf-8')

    def command(self, verb, payload=None, status=200):
        result = subprocess.run([BINARY, '--local', self.root, verb],
                                input='' if payload is None else encode(payload),
                                text=True, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stderr, '')
        reply = json.loads(result.stdout)
        self.assertEqual(reply[0], status, result.stdout)
        self.assertEqual(result.stdout, encode(reply) + '\n')
        if status != 200:
            self.assertIsNone(reply[1])
        return reply[1]

    @staticmethod
    def draft(id=ID, **fields):
        return dict(id=id, store=STORE, items=[ITEM], **fields)

    def test_both_tenders_same_total_and_idempotency(self):
        cash = self.command('close', self.draft(tender='cash'))
        self.assertEqual(cash, dict(self.draft(tender='cash'), total=10000.0,
                                    type='normal', timestamp=cash['timestamp']))
        self.assertGreater(cash['timestamp'], 0)
        self.assertEqual(self.command('close', self.draft(tender='cash')), cash)
        self.command('close', self.draft(tender='card'), status=409)
        self.command('close', self.draft(), status=409)
        self.assertEqual(self.command('history'), [cash])
        card = self.command('close', self.draft(OTHER_ID, tender='card'))
        self.assertEqual(card, dict(self.draft(OTHER_ID, tender='card'), total=cash['total'],
                                    type='normal', timestamp=card['timestamp']))
        self.assertGreater(card['timestamp'], 0)
        self.assertEqual(self.command('close', self.draft(OTHER_ID, tender='card')), card)
        self.assertCountEqual(self.command('history'), [cash, card])

    def test_rejects_missing_or_invalid_tender_without_writing(self):
        self.command('close', self.draft(), status=400)
        self.assertEqual(self.command('history'), [])
        for value in (None, 1, 'Cash', 'otro'):
            with self.subTest(tender=value):
                self.command('close', self.draft(tender=value), status=400)
                self.assertEqual(self.command('history'), [])

    def test_legacy_history_and_matching_replay(self):
        legacy = dict(self.draft(), total=10000.0, type='normal', timestamp=1)
        scope = self.root / STORE
        scope.mkdir()
        (scope / f'{ID}.json').write_text(encode(legacy), encoding='utf-8')
        self.assertEqual(self.command('history'), [legacy])
        self.assertEqual(self.command('close', self.draft()), legacy)
        self.command('close', self.draft(tender='cash'), status=409)
        self.assertEqual(self.command('history'), [legacy])

    def test_concurrent_same_tender_writes_only_once(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            tickets = list(pool.map(lambda _: self.command('close', self.draft(tender='card')), range(2)))
        self.assertEqual(tickets[0], tickets[1])
        self.assertEqual(tickets[0].get('tender'), 'card')
        self.assertEqual(self.command('history'), [tickets[0]])


if __name__ == '__main__':
    unittest.main()
