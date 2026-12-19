-- Without sign-in (AUTOPILOT_AUTH=none) the local account is called "Admin" (initial "A"), not "Você".
UPDATE users SET name = 'Admin' WHERE email = 'local@localhost' AND name = 'Você';
