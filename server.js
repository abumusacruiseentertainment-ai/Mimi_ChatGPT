import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, DATA_DIR, logActivity, planFor, plans, providerStatusSummary, creditCosts, CREDIT_COSTS } from './src/config.js';
import { attachUser, requireUser, requireAdmin, authRouter, createUser } from './src/auth.js';
import { creditSummary, expirePlanIfNeeded, refreshUser } from './src/credits.js';
import { attachUser as _a, requireUser as _u, requireAdmin as _ad, authRouter as _ar, createUser as _cu } from './src/auth.js';
