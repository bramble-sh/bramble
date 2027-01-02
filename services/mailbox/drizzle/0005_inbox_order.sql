-- An inbox read in order, and a total kept per mailbox, so neither costs more as a backlog grows.
-- The triggers are written by hand: drizzle-kit doesn't model them. Their 4096 and 512 are ROW_BYTES
-- and DELIVERY_BYTES (src/core/quota.ts).
ALTER TABLE `deliveries` ADD `created_at` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `deliveries` SET `created_at` = (SELECT m.`created_at` FROM `messages` m WHERE m.`mailbox_id` = `deliveries`.`mailbox_id` AND m.`id` = `deliveries`.`message_id`);
--> statement-breakpoint
DROP INDEX `deliveries_member`;
--> statement-breakpoint
CREATE INDEX `deliveries_inbox` ON `deliveries` (`mailbox_id`,`member`,`created_at`,`message_id`);
--> statement-breakpoint
ALTER TABLE `blob_deliveries` ADD `created_at` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `blob_deliveries` SET `created_at` = (SELECT b.`created_at` FROM `blobs` b WHERE b.`mailbox_id` = `blob_deliveries`.`mailbox_id` AND b.`hash` = `blob_deliveries`.`hash`);
--> statement-breakpoint
DROP INDEX `blob_deliveries_member`;
--> statement-breakpoint
CREATE INDEX `blob_deliveries_inbox` ON `blob_deliveries` (`mailbox_id`,`member`,`created_at`,`hash`);
--> statement-breakpoint
CREATE INDEX `blob_wants_hash` ON `blob_wants` (`mailbox_id`,`hash`,`member`);
--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `held_bytes` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `mailboxes` SET `held_bytes` =
	(SELECT coalesce(sum(`size`), 0) + count(*) * 4096 FROM `messages` WHERE `mailbox_id` = `mailboxes`.`id`)
	+ (SELECT coalesce(sum(`size`), 0) + count(*) * 4096 FROM `blobs` WHERE `mailbox_id` = `mailboxes`.`id`)
	+ (SELECT count(*) * 4096 FROM `blob_wants` WHERE `mailbox_id` = `mailboxes`.`id`)
	+ (SELECT count(*) * 512 FROM `deliveries` WHERE `mailbox_id` = `mailboxes`.`id`)
	+ (SELECT count(*) * 512 FROM `blob_deliveries` WHERE `mailbox_id` = `mailboxes`.`id`);
--> statement-breakpoint
CREATE TRIGGER `messages_held` AFTER INSERT ON `messages` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` + (NEW.`size` + 4096) WHERE `id` = NEW.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `messages_released` AFTER DELETE ON `messages` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` - (OLD.`size` + 4096) WHERE `id` = OLD.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `blobs_held` AFTER INSERT ON `blobs` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` + (NEW.`size` + 4096) WHERE `id` = NEW.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `blobs_released` AFTER DELETE ON `blobs` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` - (OLD.`size` + 4096) WHERE `id` = OLD.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `blob_wants_held` AFTER INSERT ON `blob_wants` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` + 4096 WHERE `id` = NEW.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `blob_wants_released` AFTER DELETE ON `blob_wants` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` - 4096 WHERE `id` = OLD.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `deliveries_held` AFTER INSERT ON `deliveries` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` + 512 WHERE `id` = NEW.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `deliveries_released` AFTER DELETE ON `deliveries` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` - 512 WHERE `id` = OLD.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `blob_deliveries_held` AFTER INSERT ON `blob_deliveries` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` + 512 WHERE `id` = NEW.`mailbox_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `blob_deliveries_released` AFTER DELETE ON `blob_deliveries` BEGIN
	UPDATE `mailboxes` SET `held_bytes` = `held_bytes` - 512 WHERE `id` = OLD.`mailbox_id`;
END;
