"""Integration test with the installed MemKernel wheel and local Qwen3 weights."""
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from src.local import run


class LocalTest(unittest.TestCase):
    def test_snapshot_migration_and_rollback(self):
        from memkernel.serve import project_key
        from src.local import open_store, save
        with TemporaryDirectory() as folder:
            root = Path(folder) / 'curated'
            root.mkdir()
            key = 'pi-0000000000000004'
            source = root.parent / (project_key(key) + '.npz')
            legacy = open_store(source, 128)
            legacy.write_item('language: French')
            legacy.write_item('tool output', src='T', owner='tool')
            save(legacy, source)
            before = source.read_bytes()

            def call(op, **kw):
                return run(root, dict(project=key, op=op, **kw), 128, date.today())

            info = call('inspect')
            self.assertEqual(info['facts'], ['language: French'])
            self.assertFalse((root / (key + '.npz')).exists())
            args = dict(facts=info['facts'], digest=info['digest'])
            self.assertEqual(call('import', **args)['imported'], 1)
            self.assertEqual((root / (key + '.legacy.bak')).read_bytes(), before)
            with self.assertRaises(ValueError):
                call('import', **args)
            self.assertTrue(call('rollback')['rolledBack'])
            self.assertEqual(call('state')['items'], 0)
            call('import', **args)
            call('turn', text='language: Chinese')
            with self.assertRaises(ValueError):
                call('rollback')
            self.assertEqual(source.read_bytes(), before)

    def test_custom_retention(self):
        with TemporaryDirectory() as folder:
            args = dict(project='pi-0000000000000003', userDays=2, toolDays=1)
            run(Path(folder), dict(args, op='turn', text='staging: 7777'), 128, date.today())
            result = run(Path(folder), dict(args, op='recall', query='staging', max_items=3),
                         128, date.today() + timedelta(days=2))
            self.assertEqual(result['items'], [])

    def test_reopen_replace_isolate_expire(self):
        today = date.today()
        with TemporaryDirectory() as folder:
            def call(op, days=0, project='pi-0000000000000001', **kwargs):
                data = dict(op=op, project=project, max_items=8, **kwargs)
                return run(Path(folder), data, 128, today + timedelta(days=days))

            def recall(days, query):
                items = call('recall', days, query=query)['items']
                assert isinstance(items, list)
                return items

            self.assertTrue(call('turn', text='staging 端口：7443')['stored'])
            self.assertFalse(call('turn', text='staging 端口:7443。')['stored'])
            call('turn', text='staging 端口：8443')
            self.assertEqual(call('state')['items'], 1)
            self.assertEqual(call('state', project='pi-0000000000000002')['items'], 0)
            self.assertEqual(recall(179, 'staging 端口')[0]['text'], 'staging 端口:8443')
            self.assertEqual(recall(180, 'staging 端口'), [])
            call('report', text='release build: 42')
            self.assertEqual(recall(6, 'release build')[0]['src'], 'T')
            self.assertFalse(any(it['src'] == 'T' for it in recall(7, 'release build')))


if __name__ == '__main__':
    unittest.main()
