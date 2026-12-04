INSERT INTO users (email, password_hash, role, name, phone, status)
VALUES ('admin@sellbuyanywhere.com',
        '$2a$10$LDuU6RpsoDooGfGgsL65QekG.ti9vekSr5MalvQVtrlUiEPkFT9fS',
        'admin', 'Admin', '', 'active')
ON DUPLICATE KEY UPDATE
  password_hash = VALUES(password_hash), role = 'admin', status = 'active';
