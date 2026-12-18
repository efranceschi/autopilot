-- Sign-in modes (AUTOPILOT_AUTH): besides OIDC, the server may run with
-- e-mail and password for everyone, or with no sign-in at all on localhost.
-- With passwords, someone invited to a project by e-mail creates their
-- account from the invite link: this tells the sign-in page which e-mail the
-- invite is for, and whether that e-mail already has an account.
CREATE FUNCTION invite_email(p_token_hash text) RETURNS TABLE(email citext, has_account boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT i.email, EXISTS (SELECT 1 FROM users u WHERE u.email = i.email)
    FROM invites i
   WHERE i.token_hash = p_token_hash AND i.accepted_at IS NULL AND i.expires_at > now()
$$;
REVOKE ALL ON FUNCTION invite_email FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invite_email TO autopilot_app;
