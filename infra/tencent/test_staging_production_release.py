"""Offline fixtures only. No production credential, approval, database or network.

Root-protected qualification fixtures exist only behind mocked readers; they are
not files that the real deployment entry can consume as production evidence.
"""
from contextlib import ExitStack,redirect_stdout
import base64
from datetime import datetime,timezone,timedelta
import importlib.util
import io
import json
import stat
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('release',Path(__file__).with_name('production-release.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
HEAD='a'*40;TREE='b'*40


class ServiceSandboxContract(unittest.TestCase):
    def test_api_and_worker_keep_private_inputs_read_only_while_worker_can_write_privacy_suppression(self):
        root=Path(__file__).parent
        for name in ('cisme-api.service','cisme-worker.service'):
            lines=(root/name).read_text().splitlines()
            writable=[path for line in lines if line.startswith('ReadWritePaths=')
                      for path in line.partition('=')[2].split()]
            self.assertIn('ProtectSystem=strict',lines)
            self.assertIn('/var/lib/cisme/privacy-suppression',writable)
            self.assertNotIn('/etc/cisme-wechat-pay',writable)
            self.assertFalse(any(path.startswith('/etc/cisme-wechat-pay/') for path in writable))

    def test_installed_unit_cannot_write_private_inputs_or_release(self):
        def inspect(values):
            with patch.object(m,'command',side_effect=[entry.encode() for entry in values]):
                return m.require_private_service_sandbox('cisme-worker.service',
                    ['/etc/cisme-wechat-pay/approval.json','/opt/cisme/runtime.env','/opt/cisme/releases/main'])
        self.assertIn(Path('/opt/cisme/tmp'),inspect(['cisme','strict','/opt/cisme/tmp /var/lib/cisme/privacy-suppression']))
        for values in [('root','strict','/opt/cisme/tmp'),('cisme','full','/opt/cisme/tmp'),
                       ('cisme','strict','/etc/cisme-wechat-pay /opt/cisme/tmp'),
                       ('cisme','strict','/opt/cisme /var/lib/cisme/privacy-suppression')]:
            with self.subTest(values=values),self.assertRaises(m.observe.target.Refused):inspect(values)


class MainProvenance(unittest.TestCase):
    def run_data(self,**changes):
        return dict(id=10,head_sha=HEAD,head_branch='main',event='push',status='completed',conclusion='success',
                    path='.github/workflows/ci.yml',repository={'full_name':m.REPO},**changes)

    def fetch(self,runs):
        def get(path):
            if path=='git/ref/heads/main':return {'object':{'sha':HEAD}}
            if path=='git/commits/'+HEAD:return {'sha':HEAD,'tree':{'sha':TREE}}
            return {'workflow_runs':runs}
        return get

    def test_exact_main_push_and_tree(self):
        self.assertEqual(m.reviewed_main(self.fetch([self.run_data()])),{'sha':HEAD,'tree':TREE,'ciRunId':10})

    def test_pr_branch_wrong_repo_or_old_sha_cannot_substitute_for_main_ci(self):
        for change in [{'event':'pull_request'},{'head_branch':'feature'},{'repository':{'full_name':'other/repo'}},{'head_sha':'c'*40}]:
            with self.subTest(change=change),self.assertRaises(m.observe.target.Refused):
                m.reviewed_main(self.fetch([{**self.run_data(),**change}]))

    def test_newest_main_run_must_pass_even_when_older_run_passed(self):
        for change in [{'status':'in_progress','conclusion':None},{'status':'completed','conclusion':'failure'}]:
            with self.subTest(change=change),self.assertRaisesRegex(m.observe.target.Refused,'LATEST_MAIN_CI_NOT_SUCCESSFUL'):
                m.reviewed_main(self.fetch([self.run_data(),{**self.run_data(),'id':11,**change}]))

    def test_wrong_host_refuses_before_lock_or_service_action(self):
        with patch.object(m.os,'geteuid',return_value=0),patch.object(m.observe,'identity',side_effect=m.observe.target.Refused('WRONG_TARGET')),patch.object(m.os,'open') as opened,patch.object(m,'command') as cmd:
            with self.assertRaisesRegex(m.observe.target.Refused,'WRONG_TARGET'):m.apply('/fake/release','/fake/env','/fake/qualification','synthetic-only')
            opened.assert_not_called();cmd.assert_not_called()

    def test_cli_does_not_print_driver_or_connection_exception(self):
        output=io.StringIO()
        with patch.object(m,'preflight',side_effect=ValueError('SYNTHETIC_PRIVATE_CONNECTION')),patch('sys.argv',['entry','preflight','--release','/fake','--candidate-env','/fake/env']),redirect_stdout(output):
            self.assertEqual(m.main(),1)
        self.assertNotIn('SYNTHETIC_PRIVATE_CONNECTION',output.getvalue());self.assertIn('PRODUCTION_UPGRADE_FAILED_REVIEW_REQUIRED',output.getvalue())

    def test_local_tls_preserves_certificate_validation_and_does_not_open_a_firewall(self):
        with patch.object(m,'command',return_value=b'200') as command:m.local_https_ready()
        args=command.call_args.args[0]
        self.assertIn('api.cisme.cn:443:127.0.0.1',args)
        self.assertNotIn('-k',args);self.assertNotIn('--insecure',args)
        with patch.object(m,'command',return_value=b'503'):
            with self.assertRaises(m.observe.target.Refused):m.local_https_ready()

    def test_post_stop_check_requires_each_unit_inactive_and_without_a_process(self):
        with patch.object(m,'command',side_effect=[b'inactive\n',b'0\n',b'inactive\n',b'0\n']) as command:
            m.require_services_stopped()
        self.assertEqual(len(command.call_args_list),4)
        for values in ([b'active',b'1'],[b'inactive',b'7'],[b'inactive',b'0',b'activating',b'0']):
            with self.subTest(values=values),patch.object(m,'command',side_effect=values):
                with self.assertRaisesRegex(m.observe.target.Refused,'PRODUCTION_UNITS_NOT_STOPPED'):
                    m.require_services_stopped()


class ReleaseOwnership(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='cisme-immutable-fixture-');self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name).resolve();self.release=self.root/'releases'/'candidate-main';self.release.mkdir(parents=True)
        self.dep=self.release/'node_modules'/'synthetic-package';self.dep.mkdir(parents=True)
        self.file=self.dep/'index.js';self.file.write_text('// synthetic dependency')
        self.links=self.release/'node_modules'/'.bin';self.links.mkdir()
        (self.links/'synthetic').symlink_to('../synthetic-package/index.js')
        for path in [self.root,*self.root.rglob('*')]:
            if not path.is_symlink():path.chmod(0o755 if path.is_dir() else 0o644)
        self.foreign=None

    def check(self):
        original=Path.lstat
        def fixture_stat(path,*args,**kwargs):
            info=original(path,*args,**kwargs)
            # Virtual root ownership only; no chown or production fixture.
            return SimpleNamespace(st_mode=info.st_mode,st_uid=1000 if path==self.foreign else 0)
        with patch.object(m,'ROOT',self.root),patch.object(Path,'lstat',fixture_stat):
            return m.release_directory(self.release)

    def test_immutable_dependency_tree_accepts_only_contained_bin_links(self):
        self.assertEqual(self.check(),self.release)

    def test_nested_writable_or_service_owned_dependency_is_rejected(self):
        for mode,foreign in [(0o666,None),(0o644,self.file)]:
            self.file.chmod(mode);self.foreign=foreign
            with self.subTest(mode=mode,foreign=foreign),self.assertRaises(m.observe.target.Refused):self.check()

    def test_dependency_symlink_cannot_escape_release(self):
        outside=self.root/'outside.js';outside.write_text('// outside')
        self.file.unlink();self.file.symlink_to(outside)
        with self.assertRaises(m.observe.target.Refused):self.check()


class Preflight(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='cisme-preflight-fixture-');self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name).resolve();self.releases=self.root/'releases';self.releases.mkdir()
        self.old=self.releases/'old-release';self.old.mkdir();self.new=self.releases/'new-release';self.new.mkdir()
        self.current=self.root/'current';self.current.symlink_to(self.old)
        for name in ['index.js','worker.js','package-lock.json']:(self.old/name).write_text('synthetic previous')
        self.script=b'// synthetic verify entry; never executed in these tests'
        (self.new/'migrate.mjs').write_bytes(self.script)
        self.manifest={'sourceHead':HEAD,'sourceTree':TREE,'hashes':{'migrate.mjs':m.sha(self.script)},'migrations':['20260101_first.sql']}
        (self.new/'release-manifest.json').write_text(json.dumps(self.manifest))
        self.live=self.root/'runtime.env';self.live.write_text('SYNTHETIC=old')
        self.candidate=self.root/'candidate.env';self.candidate.write_text('SYNTHETIC=new')
        self.candidate_config={**m.CLOSED,'APP_SESSION_SECRET':'synthetic-same',
                               'PRIVACY_SUPPRESSION_DIR':'/var/lib/cisme/privacy-suppression',
                               'PRIVACY_SUPPRESSION_BUCKET':'cisme-privacy-1257392443',
                               'PRIVACY_FORMAL_EXPORT_KEY':'a'*64}
        self.live_config={'APP_ENV':'staging','APP_SESSION_SECRET':'synthetic-same'}
        self.trusted_script=self.script;self.calls=[];self.suppression_mode=stat.S_IFDIR|0o700
        self.worker_writable=True

    def execute(self,services_stopped=False,resume_plan=None):
        def fetch(path):return {'type':'file','encoding':'base64','path':'scripts/release-migrate.mjs','content':base64.b64encode(self.trusted_script).decode()}
        def command(*args,**kwargs):
            if args[0][0]=='systemctl':
                if '--property=User' in args[0]:return b'cisme'
                if '--property=ProtectSystem' in args[0]:return b'strict'
                if 'cisme-worker.service' in args[0] and not self.worker_writable:return b'/opt/cisme/tmp'
                return b'/opt/cisme/tmp /var/lib/cisme/privacy-suppression'
            self.calls.append('verify');return json.dumps({'verified':True,'sourceHead':HEAD,'sourceTree':TREE}).encode()
        with ExitStack() as stack:
            original_lstat=Path.lstat
            def fixture_lstat(path,*args,**kwargs):
                if str(path)=='/var/lib/cisme/privacy-suppression':
                    return SimpleNamespace(st_mode=self.suppression_mode,st_uid=12345)
                return original_lstat(path,*args,**kwargs)
            stack.enter_context(patch.object(Path,'lstat',fixture_lstat))
            stack.enter_context(patch.object(m.pwd,'getpwnam',return_value=SimpleNamespace(pw_uid=12345)))
            for name,value in [('ROOT',self.root),('CURRENT',self.current),('LIVE',self.live),('release_directory',lambda p:Path(p)),
                               ('protected',lambda p,*args:Path(p).read_bytes()),('receipt',lambda p:json.loads(Path(p).read_bytes())),
                               ('reviewed_main',lambda fetch:{'sha':HEAD,'tree':TREE,'ciRunId':1}),('command',command)]:stack.enter_context(patch.object(m,name,value))
            stack.enter_context(patch.object(m.observe,'identity',return_value={'instanceId':'lhins-61ikz4mi'}))
            stack.enter_context(patch.object(m.observe,'protected_environment',side_effect=lambda p:self.live_config if Path(p)==self.live else self.candidate_config))
            guard=stack.enter_context(patch.object(m.observe,'guard_for_upgrade',side_effect=lambda *a:self.calls.append('live-target-guard') or {}))
            stack.enter_context(patch.object(m.journal,'inspect',side_effect=lambda:self.calls.append('journal') or {'journal':['20260101_first.sql']}))
            stack.enter_context(patch.object(m,'local_https_ready',side_effect=lambda:self.calls.append('local-https')))
            stack.enter_context(patch.object(m,'require_services_stopped',side_effect=lambda:self.calls.append('units-stopped')))
            result=m.preflight(str(self.new),str(self.candidate),fetch,services_stopped=services_stopped,resume_plan=resume_plan)
            guard.assert_called_once_with(str(self.candidate),self.manifest,HEAD,TREE)
            return result

    def test_live_guard_is_connected_before_reading_production_journal(self):
        result=self.execute();self.assertEqual(self.calls,['verify','live-target-guard','journal','local-https'])
        self.assertFalse(result['deployed']);self.assertFalse(result['permissionGranted'])

    def test_post_stop_recheck_keeps_provenance_target_and_history_checks(self):
        self.execute(services_stopped=True)
        self.assertEqual(self.calls,['verify','live-target-guard','journal','units-stopped'])

    def test_resume_after_activation_verifies_same_inputs_without_requiring_offline_https(self):
        original=self.execute();self.calls.clear()
        self.current.unlink();self.current.symlink_to(self.new)
        self.live.write_bytes(self.candidate.read_bytes());self.live_config=dict(self.candidate_config)
        result=self.execute(services_stopped=True,resume_plan=original)
        self.assertEqual(result['previous'],original['previous'])
        self.assertNotIn('local-https',self.calls);self.assertIn('units-stopped',self.calls)
        self.candidate.write_text('SYNTHETIC=changed')
        with self.assertRaisesRegex(m.observe.target.Refused,'RESUME_CANDIDATE_OR_PREVIOUS_DRIFT'):
            self.execute(services_stopped=True,resume_plan=original)

    def test_resume_does_not_accept_unrelated_live_configuration_or_rewound_history(self):
        original=self.execute();self.live.write_text('SYNTHETIC=other-operator')
        with self.assertRaisesRegex(m.observe.target.Refused,'RESUME_LIVE_STATE_DRIFT'):
            self.execute(services_stopped=True,resume_plan=original)
        self.live.write_text('SYNTHETIC=old')
        original['migrationPlan']['applied']+=1
        with self.assertRaisesRegex(m.observe.target.Refused,'RESUME_MIGRATION_HISTORY_DRIFT'):
            self.execute(services_stopped=True,resume_plan=original)

    def test_branch_candidate_refused_before_any_candidate_execution(self):
        self.manifest['sourceHead']='c'*40;(self.new/'release-manifest.json').write_text(json.dumps(self.manifest))
        with self.assertRaisesRegex(m.observe.target.Refused,'CANDIDATE_NOT_CURRENT_MAIN'):self.execute()
        self.assertEqual(self.calls,[])

    def test_self_consistent_forged_verifier_is_not_treated_as_reviewed_main(self):
        self.trusted_script=b'// different reviewed script'
        with self.assertRaisesRegex(m.observe.target.Refused,'MIGRATION_ENTRY_NOT_REVIEWED_MAIN_SOURCE'):self.execute()
        self.assertEqual(self.calls,[])

    def test_release_cannot_implicitly_rotate_other_application_keys(self):
        self.candidate_config['APP_SESSION_SECRET']='synthetic-changed'
        with self.assertRaisesRegex(m.observe.target.Refused,'IMPLICIT_SECRET_CHANGE_REFUSED'):self.execute()
        self.assertNotIn('journal',self.calls)

    def test_cos_readiness_object_path_is_not_treated_as_a_secret_rotation(self):
        self.candidate_config['COS_READINESS_OBJECT_KEY']='submissions/fixture/probe/readiness.txt'
        self.candidate_config['COS_READINESS_OBJECT_SHA256']='b'*64
        self.execute()
        self.candidate_config['S3_SECRET_ACCESS_KEY']='new-secret'
        with self.assertRaisesRegex(m.observe.target.Refused,'IMPLICIT_SECRET_CHANGE_REFUSED'):self.execute()

    def test_formal_export_key_can_be_initialized_once_but_not_rotated(self):
        self.execute()
        self.candidate_config['PRIVACY_FORMAL_EXPORT_KEY']='invalid'
        with self.assertRaisesRegex(m.observe.target.Refused,'FORMAL_EXPORT_KEY_INITIALIZATION_REQUIRED'):self.execute()
        self.candidate_config['PRIVACY_FORMAL_EXPORT_KEY']='b'*64
        self.live_config['PRIVACY_FORMAL_EXPORT_KEY']='a'*64
        with self.assertRaisesRegex(m.observe.target.Refused,'IMPLICIT_SECRET_CHANGE_REFUSED'):self.execute()

    def test_suppression_bucket_is_fixed_to_verified_standard_cos(self):
        self.candidate_config['PRIVACY_SUPPRESSION_BUCKET']='lhcos-81ddf-1257392443'
        with self.assertRaisesRegex(m.observe.target.Refused,'PRIVACY_SUPPRESSION_STANDARD_COS_REQUIRED'):self.execute()

    def test_release_cannot_implicitly_enable_traffic_or_mutating_workers(self):
        self.candidate_config['CISME_MIGRATION_READ_ONLY']='false'
        with self.assertRaisesRegex(m.observe.target.Refused,'CLOSED_COMMERCE_MAINTENANCE_CONFIG_REQUIRED'):self.execute()

    def test_child_process_injection_is_refused(self):
        self.candidate_config['NODE_TLS_REJECT_UNAUTHORIZED']='0'
        with self.assertRaisesRegex(m.observe.target.Refused,'PROCESS_INJECTION_CONFIGURATION_REFUSED'):self.execute()

    def test_suppression_directory_is_required_and_private(self):
        del self.candidate_config['PRIVACY_SUPPRESSION_DIR']
        with self.assertRaisesRegex(m.observe.target.Refused,'PRIVACY_SUPPRESSION_TARGET_REQUIRED'):self.execute()
        self.candidate_config['PRIVACY_SUPPRESSION_DIR']='/var/lib/cisme/privacy-suppression'
        self.suppression_mode=stat.S_IFDIR|0o755
        with self.assertRaisesRegex(m.observe.target.Refused,'PRIVACY_SUPPRESSION_DIRECTORY_UNSAFE'):self.execute()

    def test_worker_must_have_access_to_suppression_directory(self):
        self.worker_writable=False
        with self.assertRaisesRegex(m.observe.target.Refused,'PRIVACY_SUPPRESSION_WORKER_ACCESS_REQUIRED'):self.execute()


class Qualifications(unittest.TestCase):
    def setUp(self):
        self.plan={'main':{'sha':HEAD,'tree':TREE},'manifestSha256':'c'*64,'previous':{'directory':'/fake/old'},'migrationPlan':{'pending':['20260101_next.sql']},
                   'candidateEnvironmentSha256':'e'*64,'liveEnvironmentSha256':'f'*64}
        self.q={'schemaVersion':1,'kind':'reviewed-production-upgrade','instanceId':'lhins-61ikz4mi','database':'cisme',
                'candidateHead':HEAD,'candidateTree':TREE,'manifestSha256':'c'*64,'previous':self.plan['previous'],
                'candidateEnvironmentSha256':'e'*64,'liveEnvironmentSha256':'f'*64,
                'approvedPendingMigrations':self.plan['migrationPlan']['pending'],'reviewReference':'synthetic-fixture-only',
                'backup':{'path':'/var/backups/cisme-predeploy/synthetic.aesgcm','sha256':'d'*64}}
        self.values={}
        for key,kind in [('restore','production-protected-restore'),('rollback','same-data-application-rollback'),('writers','production-writer-inventory-and-drain'),('migrationReview','production-history-and-sql-review')]:
            value={'kind':kind,'instanceId':'lhins-61ikz4mi','candidateHead':HEAD,'previous':self.plan['previous'],
                   'verified':True,'syntheticOnly':False,'observedAtUtc':datetime.now(timezone.utc).isoformat()}
            if key=='restore':value.update(backupSha256='d'*64,globalsAndRolesVerified=True,cosObjectRestoreVerified=True,
                                           encryptionKeyRecoveryVerified=True,privacySuppressionRestoreVerified=True)
            if key=='rollback':value.update(sameDatabase=True,newWritesPreserved=True,coversPartialForwardMigration=True)
            if key=='writers':value.update(externalConsumersDisabled=True,unresolvedConsumers=[])
            if key=='migrationReview':value.update(approvedPendingMigrations=self.plan['migrationPlan']['pending'],historicalSqlIntegrityVerified=True)
            self.values[key]=value

    def check(self):
        data={}
        for key,value in self.values.items():
            b=json.dumps(value).encode();path='/synthetic/'+key;data[path]=b;self.q[key]={'path':path,'sha256':m.sha(b)}
        with patch.object(m,'receipt',return_value=self.q),patch.object(m,'protected',side_effect=lambda p,*args:data[p]),patch.object(m,'protected_digest',return_value='d'*64):
            return m.qualifications('/synthetic/qualification',self.plan)

    def test_all_reviewed_bindings_are_required(self):self.assertEqual(self.check()['database'],'cisme')

    def test_private_file_content_and_permissions_are_part_of_qualification(self):
        self.plan['privateInputs']=[{'key':'COMMERCE_FORMAL_API_V3_KEY_FILE','sha256':'e'*64,'uid':999,'mode':384}]
        with self.assertRaisesRegex(m.observe.target.Refused,'UPGRADE_BINDING'):self.check()
        self.q['privateInputs']=self.plan['privateInputs'].copy();self.check()
        for change in ({'sha256':'f'*64},{'uid':998},{'mode':420}):
            self.q['privateInputs']=[{**self.plan['privateInputs'][0],**change}]
            with self.subTest(change=change),self.assertRaisesRegex(m.observe.target.Refused,'UPGRADE_BINDING'):self.check()

    def test_qualification_binds_both_candidate_and_current_environment(self):
        for key in ('candidateEnvironmentSha256','liveEnvironmentSha256'):
            original=self.q.pop(key)
            with self.subTest(key=key),self.assertRaisesRegex(m.observe.target.Refused,'UPGRADE_BINDING'):
                self.check()
            self.q[key]=original

    def test_forward_recovery_requires_proven_resume_and_fence(self):
        self.q['recoveryMode']='forward-only'
        self.values['rollback'].update(kind='bounded-forward-recovery',newWritesPreserved=True,
            partialMigrationResumeVerified=True,maintenanceFenceVerified=True,noAutomaticOldBinaryRestart=True)
        self.assertEqual(self.check()['recoveryMode'],'forward-only')
        for key in ['newWritesPreserved','partialMigrationResumeVerified','maintenanceFenceVerified','noAutomaticOldBinaryRestart']:
            self.values['rollback'][key]=False
            with self.subTest(key=key),self.assertRaisesRegex(m.observe.target.Refused,'FORWARD_RECOVERY_REQUIRED'):self.check()
            self.values['rollback'][key]=True

    def test_unavailable_sql_requires_explicit_reviewed_schema_alternative(self):
        review=self.values['migrationReview'];review.update(historicalSqlIntegrityVerified=False,historicalSqlUnavailable=True,
            liveRestoredSchemaMatch=True,baselineSchemaSha256='a'*64,pendingSqlContentReviewed=True,unknownHistoricalSqlRiskAccepted=True)
        self.check()
        for key in ['historicalSqlUnavailable','liveRestoredSchemaMatch','pendingSqlContentReviewed','unknownHistoricalSqlRiskAccepted']:
            review[key]=False
            with self.subTest(key=key),self.assertRaisesRegex(m.observe.target.Refused,'HISTORICAL_SQL_REVIEW_REQUIRED'):self.check()
            review[key]=True

    def test_staging_target_and_test_database_refused(self):
        for key,value in [('instanceId','lhins-ei4hz4fi'),('database','cisme_test')]:
            original=self.q[key];self.q[key]=value
            with self.subTest(key=key),self.assertRaises(m.observe.target.Refused):self.check()
            self.q[key]=original

    def test_partial_restore_or_unrelated_backup_refused(self):
        for key,value in [('backupSha256','e'*64),('globalsAndRolesVerified',False),('cosObjectRestoreVerified',False),
                          ('encryptionKeyRecoveryVerified',False),('privacySuppressionRestoreVerified',False)]:
            original=self.values['restore'][key];self.values['restore'][key]=value
            with self.subTest(key=key),self.assertRaises(m.observe.target.Refused):self.check()
            self.values['restore'][key]=original

    def test_synthetic_restore_cannot_pass_as_production_restore(self):
        self.values['restore']['syntheticOnly']=True
        with self.assertRaises(m.observe.target.Refused):self.check()

    def test_rollback_that_would_lose_new_writes_is_refused(self):
        self.values['rollback']['newWritesPreserved']=False
        with self.assertRaises(m.observe.target.Refused):self.check()

    def test_unresolved_or_stale_external_writers_are_refused(self):
        self.values['writers']['unresolvedConsumers']=['synthetic-legacy-worker']
        with self.assertRaises(m.observe.target.Refused):self.check()
        self.values['writers']['unresolvedConsumers']=[]
        self.values['writers']['observedAtUtc']=(datetime.now(timezone.utc)-timedelta(minutes=16)).isoformat()
        with self.assertRaises(m.observe.target.Refused):self.check()

    def test_name_prefix_does_not_substitute_for_historical_sql_review(self):
        self.values['migrationReview']['historicalSqlIntegrityVerified']=False
        with self.assertRaises(m.observe.target.Refused):self.check()


class ForwardResumeState(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='cisme-resume-fixture-');self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name).resolve();self.state=self.root/'production-upgrades'/('main-'+HEAD[:12]+'-1')
        self.state.mkdir(parents=True,mode=0o700)
        self.candidate=self.root/'candidate.env';self.candidate.write_bytes(b'SYNTHETIC=new')
        self.release=self.root/'releases'/'candidate-main'
        self.plan={'main':{'sha':HEAD,'tree':TREE},'manifestSha256':'c'*64,
                   'candidateDirectory':str(self.release),'candidateEnvironmentSha256':m.sha(b'SYNTHETIC=new'),
                   'liveEnvironmentSha256':m.sha(b'SYNTHETIC=old')}
        self.q={'recoveryMode':'forward-only','candidateHead':HEAD,'manifestSha256':'c'*64,
                'candidateEnvironmentSha256':self.plan['candidateEnvironmentSha256']}
        self.failed={'servicesStopped':True,'databaseRestored':False,'oldApplicationRestarted':False}
        (self.state/'previous.env').write_bytes(b'SYNTHETIC=old')
        self.foreign=None;self.stopped=True;self.identity=True
        self.refresh()

    def refresh(self):
        for name,value in [('preflight.json',self.plan),('qualification.json',self.q),('forward-recovery-required.json',self.failed)]:
            (self.state/name).write_text(json.dumps(value))

    def context(self):
        stack=ExitStack();self.addCleanup(stack.close)
        original=Path.lstat
        def metadata(path,*args,**kwargs):
            info=original(path,*args,**kwargs)
            return SimpleNamespace(st_mode=info.st_mode,st_uid=1000 if path==self.foreign else 0)
        def stopped():m.require(self.stopped,'PRODUCTION_UNITS_NOT_STOPPED')
        def identity():m.require(self.identity,'WRONG_TARGET');return {}
        for name,value in [('ROOT',self.root),('protected',lambda p,*a:Path(p).read_bytes()),
                           ('receipt',lambda p:json.loads(Path(p).read_bytes())),('require_services_stopped',stopped)]:
            stack.enter_context(patch.object(m,name,value))
        stack.enter_context(patch.object(Path,'lstat',metadata))
        stack.enter_context(patch.object(m.observe,'identity',identity))
        return stack

    def check(self):
        with self.context():return m.resume_record(self.state,self.release,self.candidate)

    def test_record_requires_actual_failed_forward_installation_and_unchanged_inputs(self):
        self.assertEqual(self.check(),self.plan)
        for field,value in [('servicesStopped',False),('databaseRestored',True),('oldApplicationRestarted',True)]:
            saved=self.failed[field];self.failed[field]=value;self.refresh()
            with self.subTest(field=field),self.assertRaisesRegex(m.observe.target.Refused,'BINDING_REQUIRED'):self.check()
            self.failed[field]=saved;self.refresh()
        self.candidate.write_bytes(b'SYNTHETIC=unreviewed')
        with self.assertRaisesRegex(m.observe.target.Refused,'BINDING_REQUIRED'):self.check()

    def test_changed_private_files_refuse_resume_even_when_env_is_identical(self):
        self.plan['privateInputs']=[{'sha256':'e'*64}];self.refresh()
        with patch.object(m,'private_inputs',return_value=[{'sha256':'f'*64}]):
            with self.assertRaisesRegex(m.observe.target.Refused,'BINDING_REQUIRED'):self.check()

    def test_completed_state_wrong_host_and_running_services_cannot_resume(self):
        (self.state/'deployed.json').write_text('{}')
        with self.assertRaisesRegex(m.observe.target.Refused,'FAILED_FORWARD_UPGRADE_REQUIRED'):self.check()
        (self.state/'deployed.json').unlink()
        self.stopped=False
        with self.assertRaisesRegex(m.observe.target.Refused,'PRODUCTION_UNITS_NOT_STOPPED'):self.check()
        self.identity=False
        with self.assertRaisesRegex(m.observe.target.Refused,'WRONG_TARGET'):self.check()

    def test_unprotected_state_or_changed_previous_environment_cannot_resume(self):
        self.foreign=self.state
        with self.assertRaisesRegex(m.observe.target.Refused,'PROTECTED_UPGRADE_STATE_REQUIRED'):self.check()
        self.foreign=None;(self.state/'previous.env').write_text('SYNTHETIC=changed')
        with self.assertRaisesRegex(m.observe.target.Refused,'BINDING_REQUIRED'):self.check()

    def test_apply_resume_rechecks_fresh_qualification_before_creating_next_state(self):
        with self.context(),patch.object(m.os,'geteuid',return_value=0),patch.object(m.os,'fstat',return_value=SimpleNamespace(st_mode=stat.S_IFREG|0o600,st_uid=0)),patch.object(m,'preflight',return_value=self.plan) as preflight,patch.object(m,'qualifications',side_effect=m.observe.target.Refused('STALE_REVIEW')) as review,patch.object(m,'cutover') as cutover:
            with self.assertRaisesRegex(m.observe.target.Refused,'STALE_REVIEW'):
                m.apply(self.release,self.candidate,'/synthetic/qualification','synthetic-only',self.state)
            preflight.assert_called_once_with(self.release,self.candidate,services_stopped=True,resume_plan=self.plan)
            review.assert_called_once_with('/synthetic/qualification',self.plan)
            cutover.assert_not_called()
            self.assertEqual(len(list(self.state.parent.iterdir())),1)

    def test_cli_resume_is_explicit_and_requires_requalification(self):
        common=['entry','resume','--release',str(self.release),'--candidate-env',str(self.candidate)]
        for extra,code in [([], 'FAILED_UPGRADE_STATE_REQUIRED'),(['--resume-state',str(self.state)],'REVIEWED_QUALIFICATION_FILE_REQUIRED')]:
            output=io.StringIO()
            with patch('sys.argv',common+extra),patch.object(m,'apply') as apply,redirect_stdout(output):
                self.assertEqual(m.main(),1);apply.assert_not_called()
            self.assertIn(code,output.getvalue())


class Cutover(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='cisme-synthetic-cutover-');self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name).resolve();self.old=self.root/'old';self.old.mkdir();self.new=self.root/'new';self.new.mkdir();self.state=self.root/'state';self.state.mkdir()
        for name in ['index.js','worker.js','package-lock.json']:(self.old/name).write_text('synthetic previous '+name)
        self.live=self.root/'live.env';self.live.write_text('APP_ENV=staging\nDATABASE_URL=synthetic-original\n')
        self.candidate=self.root/'candidate.env';self.candidate.write_text('APP_ENV=production\nDATABASE_URL=synthetic-original\nCISME_MIGRATION_READ_ONLY=true\n')
        self.old_bytes=self.live.read_bytes();self.new_bytes=self.candidate.read_bytes();self.current=self.old
        self.plan={'main':{'sha':HEAD,'tree':TREE,'ciRunId':1},'previous':{'directory':str(self.old),
          'indexSha256':m.sha((self.old/'index.js').read_bytes()),'workerSha256':m.sha((self.old/'worker.js').read_bytes()),
          'packageLockSha256':m.sha((self.old/'package-lock.json').read_bytes())},
          'migrationPlan':{'pending':['20260101_next.sql']},'liveEnvironmentSha256':m.sha(self.old_bytes),'candidateEnvironmentSha256':m.sha(self.new_bytes)}
        self.q={'backup':{'sha256':'d'*64},'reviewReference':'synthetic-only'};self.commands=[];self.switches=[];self.business=['before-cutover']

    def execute(self,fail_health=False,fail_migration=False,clients=0,changed_env=False,stopped_api=False,resume_plan=None):
        def command(args,**kwargs):
            self.commands.append(args)
            if args[-1]=='up':
                if 'new-write-after-backup' not in self.business:self.business.append('new-write-after-backup')
                self.assertEqual(kwargs['env']['DATABASE_URL'],'synthetic-original')
                if fail_migration:raise m.observe.target.Refused('SYNTHETIC_PARTIAL_MIGRATION_FAILED')
                return b''.join((json.dumps({'applied':name})+'\n').encode() for name in self.plan['migrationPlan']['pending'])
            return b''
        def recheck(*args,**kwargs):
            if stopped_api and not kwargs.get('services_stopped',False):
                raise m.observe.target.Refused('PRODUCTION_LOCAL_HTTPS_NOT_READY')
            return self.plan
        def switch(directory,env,label):self.switches.append(directory);self.current=directory;self.live.write_bytes(env)
        def health(directory):
            if fail_health and directory==self.new:
                if changed_env:self.live.write_bytes(b'SYNTHETIC_OTHER_OPERATOR_CHANGE')
                raise m.observe.target.Refused('SYNTHETIC_ACTIVATION_FAILED')
        with ExitStack() as stack:
            for name,value in [('LIVE',self.live),('protected',lambda p,*a:Path(p).read_bytes()),('preflight',recheck),('command',command),('switch',switch),('healthy',health),('receipt',lambda *a:{}),('require_services_stopped',lambda:None)]:stack.enter_context(patch.object(m,name,value))
            stack.enter_context(patch.object(m.journal,'query',return_value=clients));guard=stack.enter_context(patch.object(m.observe,'guard_for_upgrade',return_value={}))
            result=m.cutover(self.plan,str(self.new),str(self.candidate),self.q,'synthetic-only',self.state,resume_plan=resume_plan)
            self.assertEqual(guard.call_count,1);return result

    def test_cutover_uses_same_database_and_closed_maintenance_mode(self):
        result=self.execute();self.assertTrue(result['deployed']);self.assertFalse(result['productionValidated']);self.assertFalse(result['commerceEnabled'])
        self.assertEqual(self.current,self.new);self.assertEqual(self.live.read_bytes(),self.new_bytes)
        self.assertTrue((self.state/'previous.env').stat().st_mode&0o777==0o600)

    def test_recheck_after_service_stop_does_not_require_an_offline_api_to_serve_https(self):
        result=self.execute(stopped_api=True)
        self.assertTrue(result['deployed'])
        self.assertEqual(self.current,self.new)

    def test_activation_failure_rolls_back_application_without_reverting_new_writes(self):
        with self.assertRaisesRegex(m.observe.target.Refused,'APPLICATION_RESTORED'):self.execute(fail_health=True)
        self.assertEqual(self.current,self.old);self.assertEqual(self.live.read_bytes(),self.old_bytes)
        self.assertIn('new-write-after-backup',self.business)
        self.assertFalse(any('pg_restore' in ' '.join(c) or 'down' in c or 'createdb' in c for c in self.commands))
        self.assertFalse(json.loads((self.state/'application-rollback.json').read_text())['databaseRestored'])

    def test_partial_forward_migration_never_triggers_old_database_restore(self):
        with self.assertRaisesRegex(m.observe.target.Refused,'APPLICATION_RESTORED'):self.execute(fail_migration=True)
        self.assertEqual(self.switches,[self.old]);self.assertIn('new-write-after-backup',self.business)

    def test_forward_only_failure_leaves_services_stopped_and_new_facts_preserved(self):
        self.q['recoveryMode']='forward-only'
        with self.assertRaisesRegex(m.observe.target.Refused,'FORWARD_RECOVERY_REQUIRED'):self.execute(fail_migration=True)
        self.assertEqual(self.switches,[]);self.assertIn('new-write-after-backup',self.business)
        self.assertFalse(any(c[:2]==['systemctl','start'] for c in self.commands))
        self.assertFalse(json.loads((self.state/'forward-recovery-required.json').read_text())['databaseRestored'])

    def test_forward_failure_then_requalified_resume_restarts_services_and_preserves_business(self):
        self.q['recoveryMode']='forward-only'
        with self.assertRaisesRegex(m.observe.target.Refused,'FORWARD_RECOVERY_REQUIRED'):
            self.execute(fail_health=True)
        self.assertEqual(self.current,self.new)
        original=dict(self.plan)
        # Operational failure repaired; live migrations already completed. A
        # separate newly qualified plan binds the actual current env/history.
        self.plan={**self.plan,'liveEnvironmentSha256':m.sha(self.live.read_bytes()),
                   'migrationPlan':{'pending':[]}}
        self.state=self.root/'resumed-state';self.state.mkdir()
        result=self.execute(stopped_api=True,resume_plan=original)
        self.assertTrue(result['deployed']);self.assertEqual(self.current,self.new)
        self.assertEqual(self.business,['before-cutover','new-write-after-backup'])
        self.assertTrue(any(c[:2]==['systemctl','start'] for c in self.commands))

    def test_undrained_client_prevents_any_migration(self):
        with self.assertRaisesRegex(m.observe.target.Refused,'APPLICATION_RESTORED'):self.execute(clients=1)
        self.assertFalse(any(c[-1]=='up' for c in self.commands));self.assertEqual(self.business,['before-cutover'])

    def test_unknown_concurrent_environment_change_is_not_overwritten_on_rollback(self):
        with self.assertRaisesRegex(m.observe.target.Refused,'ROLLBACK_ENVIRONMENT_DRIFT'):self.execute(fail_health=True,changed_env=True)
        self.assertEqual(self.live.read_bytes(),b'SYNTHETIC_OTHER_OPERATOR_CHANGE');self.assertEqual(self.switches,[self.new])

    def test_candidate_drift_is_refused_before_stopping_services(self):
        self.candidate.write_text('SYNTHETIC_CHANGED=1\n')
        with self.assertRaisesRegex(m.observe.target.Refused,'PREPARED_ENVIRONMENT_CHANGED'):self.execute()
        self.assertEqual(self.commands,[]);self.assertEqual(self.switches,[])


class PrivateInputs(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='cisme-private-binding-fixture-');self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name).resolve();self.root.chmod(0o700)
        self.key=self.root/'synthetic-key';self.key.write_text('SYNTHETIC_PRIVATE_INPUT');self.key.chmod(0o600)
        self.manifest=self.root/'trust.json'
        self.manifest.write_text(json.dumps({'schemaVersion':1,'keys':[{'id':'PUB_KEY_ID_SYNTHETIC','publicKeyFile':str(self.key)}]}));self.manifest.chmod(0o600)
        self.config={'COMMERCE_FORMAL_API_V3_KEY_FILE':str(self.key),'COMMERCE_FORMAL_PLATFORM_TRUST_FILE':str(self.manifest)}

    def check(self):
        original=Path.lstat
        host_ancestors=set(self.root.parents)
        def metadata(path,*args,**kwargs):
            info=original(path,*args,**kwargs)
            # The host's /tmp may be writable by others (including on CI).
            # Model protected ancestors outside this fixture, while keeping
            # the fixture directory's real mode for the mutable-parent test.
            mode=info.st_mode&~0o022 if path in host_ancestors else info.st_mode
            return SimpleNamespace(st_mode=mode,st_uid=0,st_gid=info.st_gid)
        with patch.object(Path,'lstat',metadata),patch.object(m.pwd,'getpwnam',return_value=SimpleNamespace(pw_uid=m.os.geteuid())):
            return m.private_inputs(self.config)

    def test_content_change_at_same_path_changes_binding_including_referenced_anchors(self):
        before=self.check();self.assertEqual(len(before),3)
        self.key.write_text('DIFFERENT_SYNTHETIC_PRIVATE_INPUT')
        after=self.check();self.assertNotEqual(before,after)
        self.assertNotEqual(before[-1]['sha256'],after[-1]['sha256'])
        self.assertNotIn('sha256',json.dumps(m.public_result({'privateInputs':after})))
        self.assertNotIn(str(self.key),json.dumps(m.public_result({'privateInputs':after})))

    def test_officer_cohort_binds_exact_bytes_even_when_paused_without_exposing_fingerprints(self):
        key='WECHAT_OFFICER_SUPPLEMENT_COHORT_FILE'
        sha_key='WECHAT_OFFICER_SUPPLEMENT_COHORT_SHA256'
        self.config={'WECHAT_OFFICER_SUPPLEMENT_ENABLED':'false'}
        self.assertEqual(self.check(),[])
        rows=[f'{n:064x}' for n in range(33)]
        digest=m.sha('\n'.join(rows).encode('ascii'))
        self.config[sha_key]=digest
        with self.assertRaisesRegex(m.observe.target.Refused,'COHORT_REQUIRED'):self.check()
        path=self.root/'supplement.json';path.write_text(json.dumps(rows));path.chmod(0o600)
        self.config[key]=str(path)
        first=self.check()
        self.assertEqual(first[0]['key'],key)
        self.assertEqual(first[0]['sha256'],m.sha(path.read_bytes()))
        path.write_text(json.dumps(rows,indent=1))
        self.assertNotEqual(first,self.check())
        self.assertEqual(m.public_result({'privateInputs':first}),{'privateInputs':{'boundFileCount':1}})
        self.config['WECHAT_OFFICER_SUPPLEMENT_ENABLED']='true'
        self.config[sha_key]='f'*64
        with self.assertRaisesRegex(m.observe.target.Refused,'COHORT_INVALID'):self.check()
        for malformed in [rows[::-1],rows[:-1],rows+['f'*64],rows[:-1]+[rows[0]],rows[:-1]+['A'*64]]:
            path.write_text(json.dumps(malformed))
            self.config[sha_key]=m.sha('\n'.join(malformed).encode('ascii'))
            with self.assertRaisesRegex(m.observe.target.Refused,'COHORT_INVALID'):self.check()
        path.write_text('not json')
        with self.assertRaisesRegex(m.observe.target.Refused,'COHORT_INVALID'):self.check()
        path.chmod(0o644)
        with self.assertRaisesRegex(m.observe.target.Refused,'FILE_UNSAFE'):self.check()

    def test_permissions_symlinks_missing_files_and_mutable_parents_are_refused(self):
        self.key.chmod(0o644)
        with self.assertRaisesRegex(m.observe.target.Refused,'FILE_UNSAFE'):self.check()
        self.key.chmod(0o600);self.root.chmod(0o777)
        with self.assertRaisesRegex(m.observe.target.Refused,'PARENT_UNSAFE'):self.check()
        self.root.chmod(0o700);self.key.unlink();self.key.symlink_to(self.manifest)
        with self.assertRaises(OSError):self.check()
        self.key.unlink()
        with self.assertRaises(OSError):self.check()


if __name__=='__main__':unittest.main()
