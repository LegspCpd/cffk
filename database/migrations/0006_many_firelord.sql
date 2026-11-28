CREATE TABLE `maintenanceLease` (
	`id` integer PRIMARY KEY NOT NULL,
	`lockedUntil` integer NOT NULL,
	`heavyRunAt` integer
);
