-- Tắt 5 check luôn báo lỗi giả.
update apps set monitor_app = false, updated_at = now()
where slug in (
  'neon-cold-rice-20739054',
  'neon-hidden-term-65742193',
  'neon-purple-wind-74663054',
  'upstash-valued-bee',
  'supabase-thanhduy-1732'
);

-- 2 app khởi động chậm.
update apps set timeout_ms = 10000, updated_at = now()
where slug in ('qr-app', 'smart-social-shopping-app');

-- Cảnh báo sau 2 lần lỗi liên tiếp.
update settings set failure_threshold = 2, updated_at = now() where id = 1;
