import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, DATA_DIR, PATHS, logActivity, planFor, plans, providerStatusSummary, creditCosts } from './src/config.js';
import { attachUser, requireUser, requireAdmin, authRouter, createUser } from './src/auth.js';
import { creditSummary, expirePlanIfNeeded, refreshUser } from './src/credits.js';
import { attachUser, requireUser, requireAdmin, authRouter, createUser } from './src/auth.js';
