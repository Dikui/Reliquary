"""Exercise local deployment selection and rollback without Docker or npm."""
import importlib.util
from contextlib import contextmanager, nullcontext, redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('deployer', Path(__file__).with_name('deploy-local.py'))
deployer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deployer)


class DeploymentTests(unittest.TestCase):
    def fixture(self):
        temp = tempfile.TemporaryDirectory()
        root = Path(temp.name).resolve()
        source, directory = root / 'source', root / 'installed'
        source.mkdir()
        directory.mkdir()
        (root / 'logs').mkdir()
        (directory / '.env').write_text('COMPOSE_FILE=docker-compose.yml\n')
        (directory / 'docker-compose.yml').write_text('services: {}\n')
        return temp, source, directory

    def test_each_application_uses_one_overlay_and_keeps_the_other_baselines(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        for name in ('VERSION', 'reliquary-admin', 'scripts/reliquary_admin.py', 'docker-compose.yml'):
            path = source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('source')
        (directory / 'scripts').mkdir()
        for base, content in ((source, 'new template'), (directory, 'custom runtime template')):
            template = base / 'config/prompt_templates/processing.yaml'
            template.parent.mkdir(parents=True)
            template.write_text(content)
        heads = iter(('head1', 'head2', 'head3', 'head4', 'head5'))
        base = {'app': 'app-base', 'frontend': 'ui-base', 'showcase': 'showcase-base',
                'showcase-agent': 'showcase-agent-base'}
        current = {name: {'id': name + '0', 'reference': name + '0', 'commit': base[name]} for name in deployer.SERVICES}
        built, image_ids, commands, build_inputs, frontend_builds = {}, {}, [], [], []
        ctx = mock.Mock(root=directory, env={'COMPOSE_FILE': 'docker-compose.yml'})
        ctx.compose.return_value = b'container'
        source_check, record_runtime = mock.Mock(), mock.Mock()
        override = directory / '.maintenance-schedule/local-deploy.images.json'
        override.parent.mkdir()
        def command(args, **kwargs):
            commands.append(args)
            if 'build-frontend-dist.sh' in args[0]:
                frontend_builds.append(args)
                return
            if 'build' in args:
                manifest = json.loads(Path(args[args.index('build') - 1]).read_text())
                build_inputs.append(manifest)
                for name, config in manifest['services'].items():
                    ref = config['image']
                    image_ids[ref] = 'built-' + str(len(image_ids))
                    built[name] = {'id': image_ids[ref], 'reference': ref, 'commit': config['build']['args']['COMMIT_ID_ARG']}
            elif 'up' in args:
                for name in args[args.index('--wait-timeout') + 2:]:
                    if name in built:
                        current[name] = built[name]
        def paths(_source, revision, head):
            return {('app-base', 'head1'): {'frontend/src/main.ts'},
                    ('ui-base', 'head1'): {'frontend/src/main.ts'},
                    ('app-base', 'head2'): {'frontend/src/main.ts', 'showcase/src/App.vue'},
                    ('head1', 'head2'): {'showcase/src/App.vue'},
                    ('showcase-base', 'head2'): {'frontend/src/main.ts', 'showcase/src/App.vue'},
                    ('app-base', 'head3'): {'frontend/src/main.ts', 'showcase/src/App.vue', 'cmd/service/main.go'},
                    ('head1', 'head3'): {'showcase/src/App.vue', 'cmd/service/main.go'},
                    ('head2', 'head3'): {'cmd/service/main.go'},
                    ('showcase-agent-base', 'head4'): {'agents/showcase/http.ts'}}.get((revision, head), {'docs/update.md'})
        def runtime(_ctx):
            return {name: {'id': info['id'], 'reference': info['reference'],
                           'labels': {'org.opencontainers.image.revision': info['commit']}}
                    for name, info in current.items()}
        def inspect(args, **_kwargs):
            ref = args[-1]
            image_id = image_ids.get(ref, next((item['id'] for item in current.values()
                                                if item['reference'] == ref), 'unused'))
            return json.dumps([{'Id': image_id}]).encode()
        with mock.patch.object(deployer.admin, 'clean_revision', side_effect=heads), \
             mock.patch.object(deployer, 'changed_paths', side_effect=paths), \
             mock.patch.object(deployer.admin, 'Context', return_value=ctx), \
             mock.patch.object(deployer.admin, 'runtime_images', side_effect=runtime), \
             mock.patch.object(deployer, 'checked_containers'), \
             mock.patch.object(deployer.admin, 'run', side_effect=inspect), \
             mock.patch.object(deployer.admin, 'record_runtime', new=record_runtime), \
             mock.patch.object(deployer.admin, 'checked_runtime_source', new=source_check), \
             mock.patch.object(deployer.subprocess, 'run', side_effect=command), \
             mock.patch('builtins.print'):
            self.assertEqual(deployer.update(source, directory, all_services=False, dry_run=False), ['frontend'])
            state = json.loads(override.read_text())['x-reliquary-revisions']
            self.assertEqual(state['app']['commit'], 'app-base')
            self.assertEqual(state['app']['id'], 'app0')
            self.assertEqual(state['frontend']['commit'], 'head1')
            first_frontend_id = state['frontend']['id']
            self.assertNotEqual(first_frontend_id, 'frontend0')
            self.assertEqual(state['showcase'], {'commit': 'showcase-base', 'id': 'showcase0'})
            self.assertEqual(deployer.update(source, directory, all_services=False, dry_run=False), ['showcase'])
            state = json.loads(override.read_text())['x-reliquary-revisions']
            self.assertEqual(state['app'], {'commit': 'app-base', 'id': 'app0'})
            self.assertEqual(state['frontend'], {'commit': 'head1', 'id': first_frontend_id})
            self.assertEqual(state['showcase']['commit'], 'head2')
            self.assertNotEqual(state['showcase']['id'], 'showcase0')
            showcase_id = state['showcase']['id']
            self.assertEqual(deployer.update(source, directory, all_services=False, dry_run=False), ['app'])
            state = json.loads(override.read_text())['x-reliquary-revisions']
            self.assertEqual(state['app']['commit'], 'head3')
            self.assertNotEqual(state['app']['id'], 'app0')
            app_id = state['app']['id']
            self.assertEqual(state['frontend']['commit'], 'head1')
            self.assertEqual(state['frontend']['id'], first_frontend_id)
            self.assertEqual(state['showcase'], {'commit': 'head2', 'id': showcase_id})
            self.assertEqual(deployer.update(source, directory, all_services=False, dry_run=False), ['showcase-agent'])
            assistant_state = json.loads(override.read_text())['x-reliquary-revisions']
            self.assertEqual(assistant_state['showcase-agent']['commit'], 'head4')
            self.assertNotEqual(assistant_state['showcase-agent']['id'], 'showcase-agent0')
            self.assertEqual({name: assistant_state[name] for name in ('app', 'frontend', 'showcase')},
                             {name: state[name] for name in ('app', 'frontend', 'showcase')})
            self.assertEqual(deployer.update(source, directory, all_services=True, dry_run=False), list(deployer.SERVICES))
            state = json.loads(override.read_text())['x-reliquary-revisions']
            self.assertEqual({item['commit'] for item in state.values()}, {'head5'})
        self.assertEqual((directory / 'config/prompt_templates/processing.yaml').read_text(),
                         'custom runtime template')
        env = deployer.admin.read_env(directory / '.env')
        self.assertEqual(env['COMPOSE_FILE'].split(os.pathsep).count(str(override)), 1)
        self.assertEqual([list(c['services']) for c in build_inputs],
                         [['frontend'], ['showcase'], ['app'], ['showcase-agent'], list(deployer.SERVICES)])
        self.assertTrue(build_inputs[1]['services']['showcase']['image'].startswith('reliquary-showcase:'))
        self.assertEqual([args[1:] for args in frontend_builds], [['--reuse-deps'], []])
        self.assertEqual(source_check.call_args_list, [
            mock.call(directory / '.maintenance-runtime', 'app0', ctx.app),
            mock.call(directory / '.maintenance-runtime', 'app0', ctx.app),
            mock.call(directory / '.maintenance-runtime', app_id, ctx.app),
        ])
        self.assertEqual(record_runtime.call_count, 2)
        ctx.compose.assert_any_call('exec', '-T', 'frontend', 'nginx', '-s', 'reload')

    def test_template_only_changes_do_not_deploy(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        with mock.patch.object(deployer.admin, 'clean_revision', return_value='head'), \
             mock.patch.object(deployer.admin.Context, 'compose'), \
             mock.patch.object(deployer.admin, 'runtime_images', return_value={
                 name: {'id': name, 'reference': name, 'labels': {'org.opencontainers.image.revision': 'base'}}
                 for name in deployer.SERVICES}), \
             mock.patch.object(deployer, 'checked_containers'), \
             mock.patch.object(deployer, 'changed_paths', return_value={'config/prompt_templates/processing.yaml'}), \
             mock.patch.object(deployer.subprocess, 'run') as run:
            self.assertEqual(deployer.deploy(source, directory), [])
        run.assert_not_called()

    def test_optional_agent_entries_do_not_rebuild_library_services(self):
        # Ticket local-pi-agent/01: each entry under agents/ has its own image and update command (ADR 0028).
        changed = {'agents/pi/Dockerfile', 'agents/pi/package-lock.json', 'agents/chat/service.ts', 'scripts/agent-local.py'}
        self.assertEqual(deployer.affected(changed), set())
        self.assertEqual(deployer.affected(changed | {'internal/handler/mcp.go'}), set(deployer.SERVICES))

    def test_showcase_paths_only_select_the_showcase(self):
        self.assertEqual(deployer.affected({'showcase/src/App.vue', 'showcase/nginx.conf', '.claude/launch.json'}),
                         {'showcase'})
        self.assertEqual(deployer.affected({'showcase/tests/shelf.test.ts'}), set())
        self.assertEqual(deployer.affected({'frontend/src/api/shelf.ts'}), {'app', 'frontend'})

    def test_showcase_agent_build_inputs_only_select_the_assistant(self):
        for paths in ({'agents/showcase/http.ts', 'agents/showcase/Dockerfile'}, {'agents/chat/pi.ts'},
                      {'agents/package-lock.json'}):
            self.assertEqual(deployer.affected(paths), {'showcase-agent'})
        self.assertEqual(deployer.affected({'agents/showcase/http.test.ts', 'agents/showcase/fixtures.test-support.ts'}), set())

    @contextmanager
    def deployed_changes(self, paths, *, baselines=None, services=deployer.SERVICES):
        # Simulate the deployed images and their source diffs without Docker or Git.
        baselines = baselines or {}
        with mock.patch.object(deployer.admin, 'clean_revision', return_value='head'), \
             mock.patch.object(deployer.admin.Context, 'compose'), \
             mock.patch.object(deployer.admin, 'runtime_images', return_value={
                 name: {'id': name, 'reference': name, 'labels': {'org.opencontainers.image.revision': 'base'}}
                 for name in services}), \
             mock.patch.object(deployer, 'checked_containers'), \
             mock.patch.object(deployer, 'changed_paths', return_value=set(paths)), \
             mock.patch.object(deployer, 'revision_file', side_effect=lambda _s, _r, name: baselines.get(name)):
            yield

    def test_migrations_block_even_manual_full_build_with_runtime_changes(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        (source / '.env.example').write_text('FEATURE=on\n')
        before = {path.name: path.read_bytes() for path in directory.iterdir()}
        for changed in ({'migrations/001.sql'}, {'.env.example', 'migrations/001.sql'},
                        {'migrations/001.sql', 'docker-compose.yml'}):
            with self.subTest(changed=changed), \
                 self.deployed_changes(changed | {'config/prompt_templates/processing.yaml'}), \
                 mock.patch.object(deployer.subprocess, 'run') as run, \
                 self.assertRaisesRegex(deployer.admin.AdminError, 'Database migrations changed'):
                deployer.deploy(source, directory, all_services=True)
            self.assertEqual({path.name: path.read_bytes() for path in directory.iterdir()}, before)
            run.assert_not_called()

    def test_env_template_default_is_reported_and_added_before_deploying(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        (source / '.env.example').write_text('FEATURE=on\n')
        env = directory / '.env'

        def apply(_source, _directory, plan, **_kwargs):
            self.assertEqual(deployer.admin.read_env(env)['FEATURE'], 'on')
            self.assertEqual(plan.ctx.env['FEATURE'], 'on')
            return plan.services

        with self.deployed_changes({'.env.example'}), \
             mock.patch.object(deployer, 'apply_update', side_effect=apply), \
             redirect_stdout(io.StringIO()) as output:
            self.assertEqual(deployer.deploy(source, directory), list(deployer.SERVICES))
        self.assertEqual(deployer.admin.read_env(env)['FEATURE'], 'on')
        self.assertIn('FEATURE 将补入模板默认值', output.getvalue())

    def test_update_adds_the_showcase_agent_and_its_volume_to_an_older_runtime(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        baselines = self.compose_fixture(source, directory)
        live = directory / 'docker-compose.yml'
        desired = source / live.name
        old = json.loads(baselines[live.name])
        showcase = {'image': 'reliquary-showcase:template', 'pull_policy': 'never'}
        old['services']['showcase'] = showcase
        baselines[live.name] = json.dumps(old).encode()
        current = json.loads(live.read_text())
        current['services']['showcase'] = {**showcase, 'image': 'installed-showcase'}
        live.write_text(json.dumps(current))
        new = json.loads(desired.read_text())
        new['services']['showcase'] = showcase
        agent = {'image': 'reliquary-showcase-agent:template', 'pull_policy': 'never',
                 'env_file': [{'path': 'showcase-agent.env', 'required': False}],
                 'volumes': [{'type': 'volume', 'source': 'showcase-agent-data', 'target': '/data'}]}
        new['services']['showcase-agent'] = agent
        new['volumes'] = {'showcase-agent-data': {'name': 'customer_showcase-agent-data'}}
        desired.write_text(json.dumps(new))
        (source / 'agents/showcase').mkdir(parents=True)
        (source / 'agents/showcase/Dockerfile').touch()

        def apply(_source, _directory, plan, **_kwargs):
            config = json.loads(live.read_text())
            self.assertEqual(config['services']['showcase-agent'], agent)
            self.assertEqual(config['services']['showcase']['image'], 'installed-showcase')
            self.assertEqual(config['volumes'], new['volumes'])
            return plan.services

        with self.deployed_changes(baselines.keys() | {'agents/showcase/Dockerfile'}, baselines=baselines,
                                   services=('app', 'frontend', 'showcase')), \
             mock.patch.object(deployer.subprocess, 'check_output', side_effect=self.compose_config_output), \
             mock.patch.object(deployer, 'apply_update', side_effect=apply), redirect_stdout(io.StringIO()):
            self.assertEqual(deployer.deploy(source, directory), list(deployer.SERVICES))

    def test_env_template_default_is_only_previewed_in_dry_run(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        (source / '.env.example').write_text('FEATURE=on\n')
        env = directory / '.env'
        before = env.read_bytes()
        with self.deployed_changes({'.env.example'}), \
             mock.patch.object(deployer.subprocess, 'run') as run, \
             redirect_stdout(io.StringIO()) as output:
            self.assertEqual(deployer.deploy(source, directory, dry_run=True), list(deployer.SERVICES))
        self.assertEqual(env.read_bytes(), before)
        self.assertFalse((directory / '.maintenance-schedule').exists())
        self.assertIn('FEATURE 将补入模板默认值', output.getvalue())
        run.assert_not_called()

    def test_env_template_external_credential_blocks_deployment(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        (source / '.env.example').write_text('FEATURE=on\nREMOTE_API_KEY=\n')
        env = directory / '.env'
        before = env.read_bytes()
        with self.deployed_changes({'.env.example'}), \
             mock.patch.object(deployer, 'apply_update') as apply, \
             self.assertRaisesRegex(deployer.admin.AdminError, r'REMOTE_API_KEY.*deploy/\.env'):
            deployer.deploy(source, directory)
        self.assertEqual(env.read_bytes(), before)
        apply.assert_not_called()

    def test_failed_deploy_restores_original_env_before_restarting_services(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        (source / '.env.example').write_text('FEATURE=on\n')
        env = directory / '.env'
        env.chmod(0o640)
        before = env.read_bytes()
        started_with = []

        def start(_ctx, _services):
            started_with.append(env.read_bytes())
            if len(started_with) == 1:
                raise deployer.admin.AdminError('app failed')

        with self.deployed_changes({'.env.example'}), \
             mock.patch.object(deployer.subprocess, 'run'), \
             mock.patch.object(deployer.admin, 'build_service_images', return_value={}), \
             mock.patch.object(deployer.admin, 'image_override', return_value={}), \
             mock.patch.object(deployer.admin, 'start_application_services', side_effect=start), \
             mock.patch.object(deployer.admin, 'record_runtime'), \
             redirect_stdout(io.StringIO()), \
             self.assertRaisesRegex(deployer.admin.AdminError, 'app failed'):
            deployer.deploy(source, directory)
        first_start, restored_start = started_with
        self.assertIn(b'FEATURE="on"', first_start)
        self.assertEqual(restored_start, before)
        self.assertEqual(env.read_bytes(), before)
        self.assertEqual(env.stat().st_mode & 0o777, 0o640)

    def config_plan(self, directory, *paths):
        ctx = mock.Mock(env={'COMPOSE_FILE': 'docker-compose.yml'})
        return deployer.DeploymentPlan(ctx, 'new', {}, {'app': 'old'}, ['app', 'frontend'], False, set(paths))

    def test_new_environment_defaults_preserve_customer_values_and_report_removed_keys(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        env = directory / '.env'
        env.write_text("COMPOSE_FILE=docker-compose.yml\nCUSTOM='keep $literal'\nREMOVED=customer\nCHANGED=customer\n")
        before = env.read_bytes()
        (source / '.env.example').write_text('CUSTOM=template\nCHANGED=new\nDEFAULT=enabled\nJWT_SECRET=placeholder\nEMPTY=\n')
        plan = self.config_plan(directory, '.env.example')
        summary = []
        with mock.patch.object(deployer, 'revision_file', return_value=b'REMOVED=before\nCHANGED=old\n'), \
             deployer.runtime_update(source, directory, plan, mock.Mock(), summary):
            values = deployer.admin.read_env(env)
            self.assertEqual({key: values[key] for key in ('CUSTOM', 'REMOVED', 'CHANGED', 'DEFAULT')},
                             {'CUSTOM': 'keep $literal', 'REMOVED': 'customer', 'CHANGED': 'customer', 'DEFAULT': 'enabled'})
            self.assertRegex(values['JWT_SECRET'], r'^[0-9a-f]{64}$')
            self.assertNotIn('EMPTY', values)
            self.assertTrue(env.read_bytes().startswith(before))
            self.assertEqual(plan.ctx.env['DEFAULT'], 'enabled')
        self.assertIn('REMOVED 已从模板删除', '\n'.join(summary))
        self.assertIn('CHANGED 的模板默认值已变更', '\n'.join(summary))
        self.assertNotIn(values['JWT_SECRET'], '\n'.join(summary))
        backup, = (directory / '.maintenance-schedule').glob('runtime-config-*')
        self.assertEqual((backup / '.env').read_bytes(), before)
        self.assertEqual(backup.stat().st_mode & 0o777, 0o700)

    def test_external_credential_must_be_supplied_before_update(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        (source / '.env.example').write_text('DEFAULT=enabled\nREMOTE_API_KEY=placeholder\n')
        env = directory / '.env'
        before = env.read_bytes()
        plan = self.config_plan(directory, '.env.example')
        with mock.patch.object(deployer, 'revision_file', return_value=None):
            with self.assertRaisesRegex(deployer.admin.AdminError, 'REMOTE_API_KEY'):
                with deployer.runtime_update(source, directory, plan, mock.Mock(), []):
                    self.fail('Deployment must be blocked before runtime writes')
            self.assertEqual(env.read_bytes(), before)
            with env.open('a') as stream:
                stream.write('REMOTE_API_KEY="provided-by-customer"\n')
            with deployer.runtime_update(source, directory, plan, mock.Mock(), []):
                self.assertEqual(deployer.admin.read_env(env)['REMOTE_API_KEY'], 'provided-by-customer')

    def compose_fixture(self, source, directory, *, custom=False, infrastructure=False):
        old = {'name': 'customer', 'services': {
            'app': {'image': 'template-app', 'pull_policy': 'never', 'environment': {'EXAMPLE': 'old'}},
            'frontend': {'image': 'template-ui', 'pull_policy': 'never'},
            'postgres': {'image': 'pg:1'},
        }}
        new = json.loads(json.dumps(old))
        new['services']['app']['environment']['EXAMPLE'] = 'new'
        if infrastructure:
            new['services']['postgres']['image'] = 'pg:2'
        runtime = json.loads(json.dumps(old))
        runtime['services']['app']['image'] = 'installed-app'
        runtime['services']['frontend']['image'] = 'installed-ui'
        if custom:
            runtime['services']['app']['environment']['EXAMPLE'] = 'customer edit'
        (directory / 'docker-compose.yml').write_text(json.dumps(runtime))
        (source / 'docker-compose.yml').write_text(json.dumps(new))
        (directory / 'config/prompt_templates').mkdir(parents=True)
        (directory / 'config/prompt_templates/processing.yaml').write_text('custom prompt')
        (directory / 'config/config.yaml').write_text('old config')
        (source / 'config').mkdir()
        (source / 'config/config.yaml').write_text('new config')
        baselines = {'docker-compose.yml': json.dumps(old).encode(), 'config/config.yaml': b'old config'}
        return baselines

    def test_generated_compose_and_config_preserve_images_and_prompt_templates(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        baselines = self.compose_fixture(source, directory)
        plan = self.config_plan(directory, *baselines)
        with mock.patch.object(deployer, 'revision_file', side_effect=lambda _s, _r, name: baselines[name]), \
             deployer.runtime_update(source, directory, plan, lambda path, *_: json.loads(path.read_text()), []):
            services = json.loads((directory / 'docker-compose.yml').read_text())['services']
            self.assertEqual(services['app']['image'], 'installed-app')
            self.assertEqual(services['frontend']['image'], 'installed-ui')
            self.assertEqual(services['app']['environment']['EXAMPLE'], 'new')
            self.assertEqual((directory / 'config/config.yaml').read_text(), 'new config')
            self.assertEqual((directory / 'config/prompt_templates/processing.yaml').read_text(), 'custom prompt')
        plan.ctx.compose.assert_called_once_with('config', '--quiet')

    def compose_config_output(self, command, *, text):
        # Stand in for `docker compose config --format json` using the synthetic template.
        return Path(command[command.index('--file') + 1]).read_text()

    def test_local_deploy_syncs_showcase_compose_before_deploying_selected_services(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        baselines = self.compose_fixture(source, directory)
        path = source / 'docker-compose.yml'
        compose = json.loads(path.read_text())
        showcase = {'image': 'reliquary-showcase:template', 'pull_policy': 'never',
                    'ports': [{'published': '8081', 'target': 80}],
                    'depends_on': {'app': {'condition': 'service_healthy'}}}
        compose['services']['showcase'] = {**showcase, 'build': {'context': './showcase'}}
        path.write_text(json.dumps(compose))
        (source / 'showcase').mkdir()
        (source / 'showcase/Dockerfile').touch()

        def apply(_source, _directory, plan, **_kwargs):
            services = json.loads((directory / 'docker-compose.yml').read_text())['services']
            self.assertEqual(services['showcase'], showcase)
            self.assertEqual(services['app']['image'], 'installed-app')
            self.assertEqual((directory / 'config/config.yaml').read_text(), 'new config')
            return plan.services

        with self.deployed_changes(baselines.keys() | {'showcase/Dockerfile'},
                                   baselines=baselines, services=deployer.BASE_APPLICATION_SERVICES), \
             mock.patch.object(deployer.subprocess, 'check_output', side_effect=self.compose_config_output), \
             mock.patch.object(deployer, 'apply_update', side_effect=apply), \
             redirect_stdout(io.StringIO()):
            self.assertEqual(deployer.deploy(source, directory), ['app', 'frontend', 'showcase'])

    # Showcase chat 08. Fake the deployed images, Compose, and loopback API.
    def test_local_deploy_removes_legacy_showcase_key_even_without_image_changes(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        config = directory / 'showcase-agent.env'
        model = "MODEL_SOURCE=api\nMODEL_API_KEY='model-$fixture'\nSHOWCASE_AGENT_SETUP_ID=accepted-setup\n"
        legacy = 'RELIQUARY_API_KEY=legacy-token\nRELIQUARY_API_KEY_ID=9\n' + model
        config.write_text(legacy)
        (source / 'scripts').mkdir()
        (source / 'scripts/agent-local.py').write_text('current entry point')
        installed_agent = directory.parent / 'scripts/agent-local.py'
        installed_agent.parent.mkdir()
        installed_agent.write_text('legacy entry point')

        def restart(_ctx, services):
            self.assertEqual(services, ['showcase-agent'])
            self.assertEqual(config.read_text(), model)

        with self.deployed_changes(set()), \
             mock.patch.object(deployer.admin, 'start_application_services', side_effect=restart) as start, \
             mock.patch('urllib.request.OpenerDirector.open', side_effect=[
                 io.BytesIO(b'{"data":[{"name":"showcase-agent","id":9,"status":"active"}]}'),
                 io.BytesIO(b'{"success":true}'),
             ]) as request, redirect_stdout(io.StringIO()):
            self.assertEqual(deployer.deploy(source, directory, dry_run=True), [])
            self.assertEqual(config.read_text(), legacy)
            self.assertEqual(installed_agent.read_text(), 'legacy entry point')
            start.assert_not_called()
            request.assert_not_called()
            self.assertEqual(deployer.deploy(source, directory), [])
        self.assertEqual(config.read_text(), model)
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(installed_agent.read_text(), 'current entry point')
        start.assert_called_once()
        base = 'http://127.0.0.1:8080/api/v1/space/api-keys'
        self.assertEqual([(call.args[0].get_method(), call.args[0].full_url) for call in request.call_args_list],
                         [('GET', base), ('DELETE', base + '/9')])

    # Showcase chat 08. Fail the Compose restart before any loopback API calls.
    def test_failed_showcase_restart_restores_configuration_for_retry(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        config = directory / 'showcase-agent.env'
        legacy = 'RELIQUARY_API_KEY=legacy-token\nSHOWCASE_AGENT_SETUP_ID=accepted-setup\n'
        config.write_text(legacy)
        with self.deployed_changes(set()), \
             mock.patch.object(deployer.admin, 'start_application_services',
                               side_effect=subprocess.CalledProcessError(1, ['docker', 'compose', 'up'])), \
             mock.patch('urllib.request.OpenerDirector.open') as request, redirect_stdout(io.StringIO()), \
             self.assertRaises(subprocess.CalledProcessError):
            deployer.deploy(source, directory)
        self.assertEqual(config.read_text(), legacy)
        request.assert_not_called()

    def test_local_deploy_requires_manual_merge_for_edited_compose_or_custom_override(self):
        for conflict in ('docker-compose.yml', 'COMPOSE_FILE'):
            with self.subTest(conflict=conflict):
                temp, source, directory = self.fixture()
                self.addCleanup(temp.cleanup)
                baselines = self.compose_fixture(source, directory, custom=conflict == 'docker-compose.yml')
                if conflict == 'COMPOSE_FILE':
                    (directory / 'custom.yml').write_text('services: {}\n')
                    (directory / '.env').write_text(f'COMPOSE_FILE=docker-compose.yml{os.pathsep}custom.yml\n')
                before = {name: (directory / name).read_bytes() for name in [*baselines, '.env']}
                with self.deployed_changes(baselines, baselines=baselines), \
                     mock.patch.object(deployer.subprocess, 'check_output', side_effect=self.compose_config_output), \
                     mock.patch.object(deployer, 'apply_update') as apply, \
                     self.assertRaisesRegex(deployer.admin.AdminError, f'{conflict}.*需要人工合并'):
                    deployer.deploy(source, directory)
                self.assertEqual({name: (directory / name).read_bytes() for name in before}, before)
                self.assertFalse((directory / '.maintenance-schedule').exists())
                apply.assert_not_called()

    def test_local_dry_run_previews_runtime_compose_and_config_without_writing(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        baselines = self.compose_fixture(source, directory)
        (source / '.env.example').write_text('FEATURE=on\n')
        before = {name: (directory / name).read_bytes() for name in [*baselines, '.env']}
        with self.deployed_changes(baselines.keys() | {'.env.example'}, baselines=baselines), \
             mock.patch.object(deployer.subprocess, 'check_output', side_effect=self.compose_config_output), \
             mock.patch.object(deployer.subprocess, 'run') as run, \
             redirect_stdout(io.StringIO()) as output:
            self.assertEqual(deployer.deploy(source, directory, dry_run=True), list(deployer.SERVICES))
        self.assertEqual({name: (directory / name).read_bytes() for name in before}, before)
        self.assertFalse((directory / '.maintenance-schedule').exists())
        for expected in ('docker-compose.yml 将更新', 'config/config.yaml 将更新', 'FEATURE 将补入模板默认值'):
            self.assertIn(expected, output.getvalue())
        run.assert_not_called()

    def test_custom_config_and_infrastructure_changes_require_manual_sync(self):
        for changed in ('compose', 'config', 'infra'):
            with self.subTest(changed=changed):
                temp, source, directory = self.fixture()
                self.addCleanup(temp.cleanup)
                baselines = self.compose_fixture(source, directory, custom=changed == 'compose',
                                                 infrastructure=changed == 'infra')
                if changed == 'config':
                    (directory / 'config/config.yaml').write_text('customer config')
                before = {name: (directory / name).read_bytes() for name in baselines}
                plan = self.config_plan(directory, *baselines)
                with mock.patch.object(deployer, 'revision_file', side_effect=lambda _s, _r, name: baselines[name]), \
                     self.assertRaisesRegex(deployer.admin.AdminError, '需要人工合并'):
                    with deployer.runtime_update(source, directory, plan, lambda path, *_: json.loads(path.read_text()), []):
                        self.fail('Deployment must be blocked by runtime customization')
                self.assertEqual({name: (directory / name).read_bytes() for name in baselines}, before)

    def test_runtime_files_are_rolled_back_if_starting_new_services_fails(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        baselines = self.compose_fixture(source, directory)
        plan = self.config_plan(directory, *baselines)._replace(images={
            name: {'reference': 'old-' + name, 'id': 'old-' + name} for name in deployer.BASE_APPLICATION_SERVICES})
        before = {name: (directory / name).read_bytes() for name in baselines}
        env = (directory / '.env').read_bytes()
        starts = []

        def start(_ctx, _services):
            starts.append((directory / 'config/config.yaml').read_bytes())
            if starts[-1] == b'new config':
                raise deployer.admin.AdminError('app failed')

        with mock.patch.object(deployer, 'revision_file', side_effect=lambda _s, _r, name: baselines[name]), \
             mock.patch.object(deployer.admin, 'build_service_images', return_value={}), \
             mock.patch.object(deployer.admin, 'image_override', return_value={}), \
             mock.patch.object(deployer.admin, 'start_application_services', side_effect=start), \
             mock.patch.object(deployer.admin, 'record_runtime'), \
             self.assertRaisesRegex(deployer.admin.AdminError, 'app failed'):
            plan.ctx.root = directory
            plan.revisions['frontend'] = 'old'
            with deployer.runtime_update(source, directory, plan, lambda path, *_: json.loads(path.read_text()), []) as rollback:
                deployer.apply_update(source, directory, plan, container_frontend=True, rollback_runtime=rollback)
        self.assertEqual(starts, [b'new config', b'old config'])
        self.assertEqual({name: (directory / name).read_bytes() for name in baselines}, before)
        self.assertEqual((directory / '.env').read_bytes(), env)

    def test_upgrade_notes_use_semver_with_exclusive_current_and_inclusive_target(self):
        temp, source, _directory = self.fixture()
        self.addCleanup(temp.cleanup)
        (source / 'docs').mkdir()
        (source / 'docs/upgrade-notes.md').write_text(
            '# Notes\n\n## 0.17.11\nLater\n\n## 0.17.10\nVerify\n\n'
            '## 0.17.10-rc.10\nPrepare\n\n## 0.17.10-rc.2\nAlready applied\n\n## 0.17.2\nEarlier\n')
        with redirect_stdout(io.StringIO()) as output:
            deployer.print_upgrade_notes(source, '0.17.10-rc.2', '0.17.10+rebuild')
        self.assertIn('Prepare', output.getvalue())
        self.assertIn('Verify', output.getvalue())
        self.assertLess(output.getvalue().index('Prepare'), output.getvalue().index('Verify'))
        for excluded in ('Later', 'Already applied', 'Earlier'):
            self.assertNotIn(excluded, output.getvalue())

    def test_failed_update_restores_files_and_restarts_old_service(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        (source / 'VERSION').write_text('1')
        override = directory / '.maintenance-schedule/local-deploy.images.json'
        override.parent.mkdir()
        old_override = b'{"old": true}\n'
        override.write_bytes(old_override)
        old_env = (directory / '.env').read_bytes()
        with mock.patch.object(deployer.admin, 'clean_revision', return_value='head'), \
             mock.patch.object(deployer.admin, 'Context', return_value=mock.Mock(root=directory, env={})), \
             mock.patch.object(deployer.admin, 'runtime_images', return_value={
                 name: {'id': name, 'reference': name, 'labels': {'org.opencontainers.image.revision': 'base'}}
                 for name in deployer.SERVICES}), \
             mock.patch.object(deployer, 'checked_containers'), \
             mock.patch.object(deployer, 'changed_paths', return_value={'cmd/service/main.go'}), \
             mock.patch.object(deployer.admin, 'record_runtime'), \
             mock.patch.object(deployer.admin, 'run', return_value=b'[{"Id":"new-image"}]'), \
             mock.patch.object(deployer.subprocess, 'run', side_effect=[None, subprocess.CalledProcessError(1, ['docker']), None]) as run:
            with self.assertRaises(subprocess.CalledProcessError):
                deployer.deploy(source, directory)
        self.assertEqual(override.read_bytes(), old_override)
        self.assertEqual((directory / '.env').read_bytes(), old_env)
        self.assertEqual(run.call_count, 3)
        self.assertIn('up', run.call_args.args[0])

    def test_failed_first_showcase_start_removes_it_before_restoring_previous_services(self):
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        ctx = mock.Mock(root=directory, env={'COMPOSE_FILE': 'docker-compose.yml'})
        images = {name: {'reference': 'old-' + name, 'id': 'old-' + name}
                  for name in deployer.BASE_APPLICATION_SERVICES}
        plan = deployer.DeploymentPlan(ctx, 'head', images, dict.fromkeys(images, 'base'),
                                       list(deployer.SERVICES), False, {'docker-compose.yml'})
        rollback = mock.Mock()
        calls = mock.Mock()
        calls.attach_mock(ctx.compose, 'compose')
        calls.attach_mock(rollback, 'config_rollback')

        def start(_ctx, services):
            calls.start(services)
            if 'showcase' in services:
                raise deployer.admin.AdminError('showcase failed')

        with mock.patch.object(deployer.admin, 'build_service_images', return_value={
            'showcase': 'new-showcase', 'showcase-agent': 'new-showcase-agent'}), \
             mock.patch.object(deployer.admin, 'image_override', return_value={}), \
             mock.patch.object(deployer.admin, 'start_application_services', side_effect=start), \
             mock.patch.object(deployer.admin, 'record_runtime'), \
             self.assertRaisesRegex(deployer.admin.AdminError, 'showcase failed'):
            deployer.apply_update(source, directory, plan, container_frontend=True, rollback_runtime=rollback)
        self.assertEqual(calls.mock_calls, [
            mock.call.start(list(deployer.SERVICES)),
            mock.call.compose('rm', '--force', '--stop', 'showcase', 'showcase-agent'),
            mock.call.config_rollback(),
            mock.call.start(list(deployer.BASE_APPLICATION_SERVICES)),
        ])


    def test_build_proxy_comes_from_runtime_env_only_when_set(self):
        for env_line, expected in (('', False), ('RELIQUARY_BUILD_PROXY=http://proxy.internal:3128\n', True)):
            temp, source, directory = self.fixture()
            self.addCleanup(temp.cleanup)
            (source / 'VERSION').write_text('1')
            (directory / '.env').write_text('COMPOSE_FILE=docker-compose.yml\n' + env_line)
            with mock.patch.dict(os.environ, {}, clear=False), \
                 mock.patch.object(deployer.admin, 'clean_revision', return_value='head'), \
                 mock.patch.object(deployer.admin, 'Context', return_value=mock.Mock(root=directory, env={})), \
                 mock.patch.object(deployer.admin, 'runtime_images', return_value={
                     name: {'id': name, 'reference': name, 'labels': {'org.opencontainers.image.revision': 'base'}}
                     for name in deployer.SERVICES}), \
                 mock.patch.object(deployer, 'checked_containers'), \
                 mock.patch.object(deployer.admin, 'checked_runtime_source'), \
                 mock.patch.object(deployer, 'changed_paths', return_value={'cmd/service/main.go'}), \
                 mock.patch.object(deployer.subprocess, 'run', side_effect=subprocess.CalledProcessError(1, ['docker'])) as run:
                os.environ.pop('RELIQUARY_BUILD_PROXY', None)
                with self.assertRaises(subprocess.CalledProcessError):
                    deployer.deploy(source, directory)
            build = run.call_args_list[0].args[0]
            self.assertEqual(build[-1], 'app')
            self.assertEqual('HTTPS_PROXY=http://proxy.internal:3128' in build, expected)
            self.assertEqual('https_proxy=http://proxy.internal:3128' in build, expected)


    def test_installed_upgrade_builds_from_git_checkout_and_advances_both_deployed_revisions(self):
        self.check_installed_upgrade()

    def test_failed_migration_keeps_previous_baseline_and_blocks_an_ordinary_deploy(self):
        self.check_installed_upgrade(fail_migration=True)

    def check_installed_upgrade(self, fail_migration=False):
        admin = deployer.admin
        temp, source, directory = self.fixture()
        self.addCleanup(temp.cleanup)
        revision = 'abcdef1234567890'
        for name in ('VERSION', 'reliquary-admin', 'scripts/reliquary_admin.py', 'docker-compose.yml'):
            path = source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('source')
        (directory / 'scripts').mkdir()
        runtime_compose = directory / 'docker-compose.yml'
        runtime_compose.write_text(json.dumps({'services': {
            name: {'image': 'old-' + name} for name in deployer.SERVICES}}))
        runtime_before = runtime_compose.read_bytes()
        (directory / 'customer-install.json').write_text(json.dumps({'status': 'base_ready', 'source': str(source)}))
        extra = 'custom.images.json'
        canonical = directory / admin.LOCAL_IMAGES
        env = directory / '.env'
        env.write_text(f'COMPOSE_FILE=docker-compose.yml{os.pathsep}{extra}{os.pathsep}{canonical}\n')
        previous = {"services": {"app": {"image": "old-app"}}, "x-reliquary-revisions": {}}
        admin.json_write(canonical, previous)
        ctx = mock.Mock(root=directory, env={}, app='app', direct=False, local_server=None,
                        stopped=mock.Mock(return_value=nullcontext()))
        def compose(*args):
            if args == ('config', '--services'):
                return '\n'.join(deployer.SERVICES).encode()
            return args[-1].encode() if args[0] == 'ps' else b''
        ctx.compose.side_effect = compose
        built = {}
        current = {}

        def docker(args, *, cwd, env, check):
            if 'build' in args:
                self.assertEqual(cwd, source)
                self.assertIn(str(source / 'docker-compose.yml'), args)
                self.assertIn(str(directory / '.env'), args)
                build = json.loads(Path(args[args.index('build') - 1]).read_text())['services']
                self.assertEqual(build['frontend']['build']['dockerfile'], 'Dockerfile.build')
                self.assertEqual(set(build), set(deployer.SERVICES))
                for name, spec in build.items():
                    self.assertEqual(spec['build']['args']['COMMIT_ID_ARG'], revision)
                    built[name] = spec['image']
            if 'up' in args:
                self.assertEqual(cwd, directory)
                self.assertIn('--no-build', args)
                current.update({name: {'id': ref, 'reference': ref, 'labels': {
                    'org.opencontainers.image.revision': revision} if name == 'app' else {}}
                    for name, ref in built.items()})

        def cli(command, *_args, **_kwargs):
            if command in ('export-sources', 'migrate', 'verify'):
                stage = ctx.env['COMPOSE_FILE'].split(os.pathsep)[-1]
                self.assertNotEqual(stage, str(canonical))
                spec = json.loads(Path(stage).read_text())['services']['app']
                self.assertEqual(spec['image'], built['app'])
                self.assertEqual(spec['environment']['AUTO_MIGRATE'], 'false')
                self.assertEqual(json.loads(canonical.read_text()), previous)
            if command == 'migrate' and fail_migration:
                raise admin.AdminError('migration failed')
            return {'paused': True}
        ctx.cli_json.side_effect = cli

        def inspect(args):
            if args[:3] == ['docker', 'image', 'inspect']:
                return json.dumps([{'Id': args[-1], 'Config': {'Labels': {
                    'org.opencontainers.image.revision': revision}}}]).encode()
            self.assertEqual(args[:2], ['docker', 'inspect'])
            return json.dumps([{'Image': current[args[-1]]['id']}]).encode()

        with mock.patch.object(admin, 'ROOT', directory), \
             mock.patch.object(admin, 'Context', return_value=ctx), \
             mock.patch.object(admin, 'clean_revision', return_value=revision), \
             mock.patch.object(admin, 'run', side_effect=inspect), \
             mock.patch.object(admin, 'runtime_images', side_effect=lambda _: current), \
             mock.patch.object(admin, 'record_runtime') as record, \
             mock.patch.object(admin, 'backup') as backup, \
             mock.patch.object(admin.subprocess, 'run', side_effect=docker) as run, \
             mock.patch('builtins.print'):
            if fail_migration:
                with self.assertRaisesRegex(admin.AdminError, 'migration failed'):
                    admin.main(['upgrade'])
                self.assertEqual(json.loads(canonical.read_text()), previous)
                self.assertTrue((directory / admin.PENDING_UPGRADE).is_file())
                record.assert_not_called()
                with self.assertRaisesRegex(admin.AdminError, 'upgrade is pending'):
                    deployer.deploy(source, directory)
                self.assertEqual(run.call_count, 1)
                self.assertNotIn(mock.call('resume'), ctx.cli_json.call_args_list)
            else:
                self.assertEqual(admin.main(['upgrade']), 0)
                self.assertFalse((directory / admin.PENDING_UPGRADE).exists())
                self.assertEqual(admin.read_env(env)['COMPOSE_FILE'].split(os.pathsep),
                                 ['docker-compose.yml', extra, str(canonical)])
                state = json.loads(canonical.read_text())['x-reliquary-revisions']
                self.assertEqual(state, {name: {'commit': revision, 'id': ref} for name, ref in built.items()})
                record.assert_called_once_with(ctx, source)
                with mock.patch.object(deployer, 'changed_paths', side_effect=lambda _, old, new:
                                       set() if old == new else {'migrations/new.sql'}):
                    self.assertEqual(deployer.deploy(source, directory), [])
                    with mock.patch.object(admin, 'clean_revision', return_value='next-commit'):
                        with self.assertRaisesRegex(admin.AdminError, 'Database migrations changed'):
                            deployer.deploy(source, directory)
                self.assertEqual(run.call_count, 2)
            backup.assert_not_called()
            self.assertEqual(runtime_compose.read_bytes(), runtime_before)

if __name__ == '__main__':
    unittest.main()
