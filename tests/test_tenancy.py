"""Organization isolation: separate databases, shared bucket, resource routing, and roles."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.test_workflow import app, jobs, tenancy
import documents
import object_storage as storage


class TenancyTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        data = patch.object(jobs, "DATA", Path(temp.name))
        data.start()
        self.addCleanup(data.stop)
        env = patch.dict("os.environ", {"APP_PASSWORD": ""})
        env.start()
        self.addCleanup(env.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()

    def test_bootstrap_creates_default_org_and_owner(self):
        self.assertIn(tenancy.DEFAULT_ORG, tenancy.org_ids())
        owner = tenancy.get_user_by_name("asr")
        self.assertIsNotNone(owner)
        self.assertEqual(tenancy.role_in(owner["id"], tenancy.DEFAULT_ORG), "owner")
        # 默认组织沿用历史布局与原始 bucket，存量数据无需迁移。
        self.assertEqual(tenancy.org_root(tenancy.DEFAULT_ORG), jobs.DATA)
        self.assertEqual(tenancy.org_bucket(tenancy.DEFAULT_ORG), storage.bucket())

    def test_documents_isolated_between_orgs(self):
        owner = tenancy.get_user_by_name("asr")
        org_b = tenancy.create_org("组织B", owner["id"])
        tenancy.initialize_org(org_b)
        with tenancy.context(tenancy.DEFAULT_ORG):
            with jobs.transaction() as db:
                a = documents.create(db, "甲文档", "正文")
                a["saved"] = True
                documents.save(db, a)
        with tenancy.context(org_b):
            with jobs.transaction() as db:
                b = documents.create(db, "乙文档", "正文")
                b["saved"] = True
                documents.save(db, b)
            self.assertEqual([d["title"] for d in documents.list_documents()], ["乙文档"])
        with tenancy.context(tenancy.DEFAULT_ORG):
            self.assertEqual([d["title"] for d in documents.list_documents()], ["甲文档"])
        self.assertNotEqual(tenancy.org_db_path(tenancy.DEFAULT_ORG), tenancy.org_db_path(org_b))
        self.assertTrue(tenancy.org_db_path(org_b).is_file())

    def test_shared_bucket_key_prefix_and_resource_routing(self):
        owner = tenancy.get_user_by_name("asr")
        org_b = tenancy.create_org("组织B", owner["id"])
        tenancy.initialize_org(org_b)
        # 所有组织共用一个私有桶（应用账号策略只授权该桶）；隔离由对象键前缀保证。
        self.assertEqual(tenancy.org_bucket(tenancy.DEFAULT_ORG), tenancy.org_bucket(org_b))
        with tenancy.context(org_b):
            self.assertEqual(storage.bucket(), tenancy.org_bucket(org_b))
            key_b = storage.key(jobs.source_path("job-b", 0))
            tenancy.register("res-b", "job")
        with tenancy.context(tenancy.DEFAULT_ORG):
            self.assertEqual(storage.bucket(), tenancy.org_bucket(tenancy.DEFAULT_ORG))
            key_a = storage.key(jobs.source_path("job-a", 0))
            tenancy.register("res-a", "job")
        self.assertTrue(key_b.startswith(f"orgs/{org_b}/"))
        self.assertFalse(key_a.startswith("orgs/"))
        self.assertNotEqual(key_a, key_b)
        self.assertEqual(tenancy.org_of("res-b"), org_b)
        self.assertEqual(tenancy.org_of("res-a"), tenancy.DEFAULT_ORG)
        self.assertIsNone(tenancy.org_of("missing"))

    def test_roles_and_membership(self):
        owner = tenancy.get_user_by_name("asr")
        org_b = tenancy.create_org("组织B", owner["id"])
        member = tenancy.create_user("bob", "pw123456", "Bob")
        tenancy.add_member(member, org_b, "member")
        self.assertEqual(tenancy.role_in(member, org_b), "member")
        self.assertIsNone(tenancy.role_in(member, tenancy.DEFAULT_ORG))
        self.assertEqual([m["org_id"] for m in tenancy.memberships(member)], [org_b])
        with self.assertRaises(ValueError):
            tenancy.add_member(member, org_b, "superuser")

    def test_login_lands_in_members_own_org(self):
        owner = tenancy.get_user_by_name("asr")
        org_b = tenancy.create_org("组织B", owner["id"])
        tenancy.initialize_org(org_b)
        member = tenancy.create_user("bob", "pw123456", "Bob")
        tenancy.add_member(member, org_b, "member")
        with tenancy.context(org_b):
            with jobs.transaction() as db:
                doc = documents.create(db, "乙文档", "正文")
                doc["saved"] = True
                documents.save(db, doc)
        client = app.app.test_client()
        login = client.post("/login", data={"username": "bob", "password": "pw123456", "next": "/"})
        self.assertEqual(login.status_code, 303)
        listed = client.get("/api/documents", headers={"X-ASR-Request": "1"})
        self.assertEqual(listed.status_code, 200)
        self.assertEqual([d["title"] for d in listed.json["documents"]], ["乙文档"])
        # 默认组织所有者看不到组织B的数据。
        owner_client = app.app.test_client()
        owner_client.post("/login", data={"username": "asr", "password": "", "next": "/"})
        # 开放模式下所有者自动登录；其默认组织无乙文档。
        owner_listed = owner_client.get("/api/documents", headers={"X-ASR-Request": "1"})
        self.assertNotIn("乙文档", [d["title"] for d in owner_listed.json["documents"]])

    def test_legacy_profile_migration(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(jobs, "DATA", Path(tmp)):
                (jobs.DATA / "profile-password.json").write_text('{"password": "legacy-pass-9"}', encoding="utf-8")
                (jobs.DATA / "profile.json").write_text('{"nickname": "旧昵称"}', encoding="utf-8")
                Image.new("RGB", (10, 10)).save(jobs.DATA / "profile-avatar.png")
                tenancy.bootstrap()
                owner = tenancy.get_user_by_name("asr")
                self.assertEqual(owner["nickname"], "旧昵称")
                self.assertTrue(tenancy.verify_password(owner["password_hash"], "legacy-pass-9"))
                self.assertTrue((jobs.DATA / "avatars" / f"{owner['id']}.png").is_file())


class OrgManagementTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        data = patch.object(jobs, "DATA", Path(temp.name))
        data.start()
        self.addCleanup(data.stop)
        env = patch.dict("os.environ", {"APP_PASSWORD": ""})
        env.start()
        self.addCleanup(env.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()
        self.client = app.app.test_client()
        self.headers = {"X-ASR-Request": "1"}  # 开放模式下即所有者

    def create_owned_org(self, name):
        org_id = tenancy.create_org(name, tenancy.get_user_by_name("asr")["id"])
        tenancy.initialize_org(org_id)
        return org_id

    def test_org_lifecycle_and_members(self):
        org_id = self.create_owned_org("新组织")
        renamed = self.client.put(f"/api/orgs/{org_id}", json={"name": "改名组织"}, headers=self.headers)
        self.assertEqual(renamed.json["name"], "改名组织")
        added = self.client.post(f"/api/orgs/{org_id}/members", headers=self.headers,
                                 json={"username": "alice", "password": "pw123456", "role": "member", "nickname": "Alice"})
        self.assertEqual(added.status_code, 201)
        uid = added.json["id"]
        dup = self.client.post(f"/api/orgs/{org_id}/members", headers=self.headers,
                               json={"username": "alice", "password": "pw123456"})
        self.assertEqual(dup.status_code, 409)
        members = self.client.get(f"/api/orgs/{org_id}/members", headers=self.headers).json["members"]
        self.assertEqual({m["username"] for m in members}, {"asr", "alice"})
        promoted = self.client.put(f"/api/orgs/{org_id}/members/{uid}", json={"role": "admin"}, headers=self.headers)
        self.assertEqual(promoted.json["role"], "admin")
        reset = self.client.post(f"/api/orgs/{org_id}/members/{uid}/password",
                                 json={"password": "newpw123"}, headers=self.headers)
        self.assertEqual(reset.status_code, 200)
        alice = app.app.test_client()
        self.assertEqual(alice.post("/login", data={"username": "alice", "password": "newpw123", "next": "/"}).status_code, 303)
        removed = self.client.delete(f"/api/orgs/{org_id}/members/{uid}", headers=self.headers)
        self.assertEqual(removed.status_code, 200)
        owner = tenancy.get_user_by_name("asr")
        self.assertEqual(self.client.delete(f"/api/orgs/{org_id}/members/{owner['id']}", headers=self.headers).status_code, 403)

    def test_member_cannot_manage(self):
        org_id = self.create_owned_org("组织")
        uid = self.client.post(f"/api/orgs/{org_id}/members", headers=self.headers,
                               json={"username": "bob", "password": "pw123456", "role": "member"}).json["id"]
        bob = app.app.test_client()
        bob.post("/login", data={"username": "bob", "password": "pw123456", "next": "/"})
        self.assertEqual(bob.get(f"/api/orgs/{org_id}/members", headers=self.headers).status_code, 200)
        self.assertEqual(bob.post(f"/api/orgs/{org_id}/members", headers=self.headers,
                                  json={"username": "eve", "password": "pw123456"}).status_code, 403)
        self.assertEqual(bob.put(f"/api/orgs/{org_id}", json={"name": "x"}, headers=self.headers).status_code, 403)
        self.assertEqual(bob.put(f"/api/orgs/{org_id}/members/{uid}", json={"role": "admin"}, headers=self.headers).status_code, 403)

    def test_switch_org_updates_session(self):
        org_id = self.create_owned_org("第二组织")
        listed = self.client.get("/api/orgs", headers=self.headers).json
        self.assertEqual(listed["current"], tenancy.DEFAULT_ORG)
        self.assertEqual({o["org_id"] for o in listed["orgs"]}, {tenancy.DEFAULT_ORG, org_id})
        switched = self.client.post("/api/session/org", json={"org_id": org_id}, headers=self.headers)
        self.assertEqual(switched.status_code, 200)
        self.assertEqual(self.client.get("/api/orgs", headers=self.headers).json["current"], org_id)
        # 非成员组织拒绝切换。
        outsider = tenancy.create_org("外部组织", None)
        self.assertEqual(self.client.post("/api/session/org", json={"org_id": outsider}, headers=self.headers).status_code, 403)


class SuperuserTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        data = patch.object(jobs, "DATA", Path(temp.name))
        data.start()
        self.addCleanup(data.stop)
        # 非空 APP_PASSWORD 关闭开放模式，确保以 admin 会话而非自动所有者身份测试。
        env = patch.dict("os.environ", {"APP_PASSWORD": "owner-pw-xyz", "ADMIN_PASSWORD": "admin-test-pw"})
        env.start()
        self.addCleanup(env.stop)
        tenancy.bootstrap()
        tenancy.initialize_all()
        self.headers = {"X-ASR-Request": "1"}
        self.admin = app.app.test_client()
        login = self.admin.post("/login", data={"username": "admin", "password": "admin-test-pw", "next": "/"})
        self.assertEqual(login.status_code, 303)
        self.assertNotIn("error", login.headers["Location"])  # 登录成功而非错误重定向

    def test_admin_provisioned_as_superuser_idempotently(self):
        admin = tenancy.get_user_by_name("admin")
        self.assertIsNotNone(admin)
        self.assertTrue(admin["superuser"])
        self.assertTrue(tenancy.is_superuser(admin["id"]))
        tenancy.bootstrap()  # 再次引导不重复创建。
        self.assertIsNotNone(tenancy.get_user_by_name("admin"))

    def test_admin_workspace_is_isolated_from_default_org(self):
        admin_id = tenancy.get_user_by_name("admin")["id"]
        self.assertEqual(tenancy.role_in(admin_id, tenancy.ADMIN_ORG), "owner")
        self.assertNotEqual(tenancy.org_db_path(tenancy.ADMIN_ORG),
                            tenancy.org_db_path(tenancy.DEFAULT_ORG))
        with tenancy.context(tenancy.DEFAULT_ORG):
            with jobs.transaction() as db:
                doc = documents.create(db, "紫荆创友文档", "正文")
                doc["saved"] = True
                documents.save(db, doc)
        self.assertEqual(self.admin.get("/api/orgs", headers=self.headers).json["current"],
                         tenancy.ADMIN_ORG)
        self.assertEqual(self.admin.get("/api/documents", headers=self.headers).json["documents"], [])
        self.assertTrue(self.admin.get("/api/orgs", headers=self.headers).json["can_manage_orgs"])
        old_session = app.session_serializer().dumps({"u": admin_id, "o": tenancy.DEFAULT_ORG})
        self.admin.set_cookie("zijing_session", old_session)
        self.assertEqual(self.admin.get("/api/orgs", headers=self.headers).json["current"],
                         tenancy.ADMIN_ORG)
        self.assertEqual(self.admin.get("/api/task-groups", headers=self.headers).json["task_groups"][0]["name"],
                         "默认")
        tenancy.bootstrap()
        self.assertEqual(tenancy.org_ids().count(tenancy.ADMIN_ORG), 1)

    def test_admin_login_wrong_password_rejected(self):
        client = app.app.test_client()
        bad = client.post("/login", data={"username": "admin", "password": "wrong", "next": "/"})
        self.assertIn("error=1", bad.headers["Location"])

    def test_admin_manages_org_without_membership(self):
        owner = tenancy.get_user_by_name("asr")
        org_id = tenancy.create_org("某组织", owner["id"])
        tenancy.initialize_org(org_id)
        self.assertIsNone(tenancy.role_in(tenancy.get_user_by_name("admin")["id"], org_id))
        renamed = self.admin.put(f"/api/orgs/{org_id}", json={"name": "改名组织"}, headers=self.headers)
        self.assertEqual(renamed.status_code, 200)
        added = self.admin.post(f"/api/orgs/{org_id}/members", headers=self.headers,
                                json={"username": "carol", "password": "pw123456", "role": "member"})
        self.assertEqual(added.status_code, 201)
        reset = self.admin.post(f"/api/orgs/{org_id}/members/{added.json['id']}/password",
                                json={"password": "newpw123"}, headers=self.headers)
        self.assertEqual(reset.status_code, 200)
        listed = self.admin.get("/api/orgs", headers=self.headers).json["orgs"]
        self.assertIn(org_id, [o["org_id"] for o in listed])
        switched = self.admin.post("/api/session/org", json={"org_id": org_id}, headers=self.headers)
        self.assertEqual(switched.status_code, 403)
        self.assertEqual(self.admin.get("/api/orgs", headers=self.headers).json["current"],
                         tenancy.ADMIN_ORG)


    def test_org_management_requires_admin_grant_and_default_org(self):
        owner = app.app.test_client()
        owner.post("/login", data={"username": "asr", "password": "owner-pw-xyz", "next": "/"})
        self.assertFalse(owner.get("/api/orgs", headers=self.headers).json["can_manage_orgs"])
        self.assertEqual(owner.post("/api/orgs", json={"name": "组织"}, headers=self.headers).status_code, 403)

        path = f"/api/orgs/{tenancy.DEFAULT_ORG}/members"
        payload = {"username": "manager", "password": "manager-pw", "role": "admin"}
        self.assertEqual(owner.post(path, json=payload, headers=self.headers).status_code, 403)
        added = self.admin.post(path, json=payload, headers=self.headers)
        self.assertEqual(added.status_code, 201)
        member_path = f"{path}/{added.json['id']}"
        self.assertEqual(owner.put(member_path, json={"role": "member"}, headers=self.headers).status_code, 403)

        manager = app.app.test_client()
        manager.post("/login", data={"username": "manager", "password": "manager-pw", "next": "/"})
        self.assertTrue(manager.get("/api/orgs", headers=self.headers).json["can_manage_orgs"])
        created = manager.post("/api/orgs", json={"name": "新组织"}, headers=self.headers)
        self.assertEqual(created.status_code, 201)
        self.assertEqual(self.admin.post("/api/session/org", json={"org_id": created.json["id"]},
                                         headers=self.headers).status_code, 403)
        self.assertTrue(self.admin.get("/api/orgs", headers=self.headers).json["can_manage_orgs"])

    def test_superuser_hidden_from_non_privileged_org_members(self):
        created = self.admin.post("/api/orgs", json={"name": "普通组织"}, headers=self.headers)
        org_id = created.json["id"]
        members = self.admin.get(f"/api/orgs/{org_id}/members", headers=self.headers).json["members"]
        self.assertNotIn("admin", [m["username"] for m in members])
        privileged = self.admin.get(f"/api/orgs/{tenancy.ADMIN_ORG}/members", headers=self.headers).json["members"]
        self.assertIn("admin", [m["username"] for m in privileged])

    def test_username_unique_across_orgs(self):
        org_a = self.admin.post("/api/orgs", json={"name": "组织A"}, headers=self.headers).json["id"]
        org_b = self.admin.post("/api/orgs", json={"name": "组织B"}, headers=self.headers).json["id"]
        added = self.admin.post(f"/api/orgs/{org_a}/members", headers=self.headers,
                                json={"username": "alice", "password": "pw123456", "role": "member"})
        self.assertEqual(added.status_code, 201)
        dup = self.admin.post(f"/api/orgs/{org_b}/members", headers=self.headers,
                              json={"username": "alice", "password": "pw123456", "role": "member"})
        self.assertEqual(dup.status_code, 409)
