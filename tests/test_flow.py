import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from app import create_app


class LoginFlowTest(unittest.TestCase):
    origin = "http://localhost"
    headers = {"Origin": origin}

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.app = create_app(self.origin, Path(self.directory.name) / "test.sqlite3", "demo")
        self.pc = self.app.test_client()
        self.phone = self.app.test_client()
        self.stranger = self.app.test_client()

    def create_request(self):
        response = self.pc.post("/api/requests", headers=self.headers)
        return "/api/requests/" + response.json["id"], "/scan/" + response.json["id"]

    def sign_in_mobile(self):
        response = self.phone.post("/mobile", data={"password": "demo"}, headers=self.headers)
        self.assertEqual(response.status_code, 303)

    def assert_single_bay_gallery(self, page):
        self.assertIn('id="scene"', page)
        self.assertIn("浅湾", page)
        self.assertNotIn("data-scene", page)
        for retired in ("金属纽结", "行星轨道", "粒子波面"):
            self.assertNotIn(retired, page)

    def test_anonymous_home_is_the_gallery(self):
        home = self.pc.get("/").text
        self.assert_single_bay_gallery(home)
        self.assertIn('href="/login"', home)
        self.assertNotIn('id="qr"', home)
        self.assertIn('id="qr"', self.pc.get("/login").text)

    def test_browser_binding_and_explicit_approval(self):
        api, scan = self.create_request()
        image = self.pc.get(api + "/image")
        self.assertEqual(image.mimetype, "image/svg+xml")
        image.close()
        self.assertEqual(self.stranger.get(api).status_code, 404)
        self.assertEqual(self.pc.get(api).json["state"], "pending")
        self.assertEqual(self.phone.post(scan, headers=self.headers).status_code, 401)
        self.sign_in_mobile()
        self.assertEqual(self.phone.get(scan).status_code, 200)
        self.assertEqual(self.pc.get(api).json["state"], "pending")
        self.assertEqual(self.phone.post(scan).status_code, 403)
        self.assertEqual(self.phone.post(scan, headers=self.headers).status_code, 303)
        self.assertEqual(self.phone.post(scan, headers=self.headers).status_code, 409)
        self.assertEqual(self.stranger.post(api + "/complete", headers=self.headers).status_code, 409)
        self.assertEqual(self.pc.post(api + "/complete", headers=self.headers).status_code, 200)
        self.assertEqual(self.pc.get(api).json["state"], "consumed")
        self.assertEqual(self.pc.post(api + "/complete", headers=self.headers).status_code, 409)
        self.assert_single_bay_gallery(self.pc.get("/").text)
        self.assertIn("扫码登录测试", self.phone.get("/").text)
        self.assertEqual(self.pc.post("/logout", headers=self.headers).status_code, 303)
        self.assertIn("扫码登录测试", self.pc.get("/").text)

    def test_one_tap_login_is_opt_in(self):
        self.assertEqual(self.phone.post("/mobile", data={"quick": "1"}, headers=self.headers).status_code, 401)
        quick = create_app(self.origin, Path(self.directory.name) / "quick.sqlite3",
                           "demo", quick_demo=True).test_client()
        self.assertEqual(quick.post("/mobile", data={"quick": "1"}, headers=self.headers).status_code, 303)
        mobile = quick.get("/mobile").text
        self.assert_single_bay_gallery(mobile)
        self.assertIn('id="native-scan"', mobile)

    def test_expired_request_cannot_be_approved(self):
        self.sign_in_mobile()
        with patch("app.time.time", return_value=1000):
            api, scan = self.create_request()
        with patch("app.time.time", return_value=1120):
            self.assertEqual(self.pc.get(api).json["state"], "expired")
            self.assertEqual(self.phone.get(scan).status_code, 410)
            self.assertEqual(self.phone.post(scan, headers=self.headers).status_code, 409)
            self.assertEqual(self.pc.post(api + "/complete", headers=self.headers).status_code, 409)

    def test_concurrent_completion_issues_one_session(self):
        api, scan = self.create_request()
        self.sign_in_mobile()
        self.phone.post(scan, headers=self.headers)
        owner = self.pc.get_cookie("qr3d_qr_owner").value
        gate = threading.Barrier(2, timeout=5)

        def complete():
            browser = self.app.test_client()
            browser.set_cookie("qr3d_qr_owner", owner)
            gate.wait()
            return browser.post(api + "/complete", headers=self.headers).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: complete(), range(2)))
        self.assertEqual(sorted(results), [200, 409])


if __name__ == "__main__":
    unittest.main()
