package server

import "testing"

func TestLoginAndCredentialViewsAreDetectedBeforeModelReturn(t *testing.T) {
	for _, text := range []string{
		`textbox "Password"`, `verification code`, `OTP`, `请登录`, `登录后继续`, `登录账号`, `扫码登录`, `验证码`, `密码`,
	} {
		if !loginOrCredential(text) {
			t.Errorf("login or credential view was not detected: %q", text)
		}
	}
	for _, text := range []string{`heading "Search results"`, `button "Continue"`} {
		if loginOrCredential(text) {
			t.Errorf("ordinary page was treated as a login view: %q", text)
		}
	}
}
