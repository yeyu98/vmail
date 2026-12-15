-- 收信时提取的验证码与关键链接；NULL 表示提取功能上线前入库，读取时补算。
ALTER TABLE emails ADD COLUMN codes TEXT;
ALTER TABLE emails ADD COLUMN links TEXT;
