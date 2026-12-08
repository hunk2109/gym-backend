import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource, MoreThanOrEqual } from 'typeorm';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth, UserRecord } from 'firebase-admin/auth';
import { getFirestore, Firestore, FieldValue } from 'firebase-admin/firestore';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { GymSettings } from '../../entities/gym-settings.entity';
import { Sale } from '../../entities/sale.entity';
import { Payment } from '../../entities/payment.entity';
import { CashRegister } from '../../entities/cash-register.entity';
import { Product } from '../../entities/product.entity';
import { Member } from '../../entities/member.entity';
import { Attendance } from '../../entities/attendance.entity';
import { User, UserRole } from '../../entities/user.entity';

export interface CloudVisorStatus {
  enabled: boolean;
  syncing: boolean;
  gymId: string | null;
  projectId: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  counts: {
    sales: number;
    payments: number;
    cashRegisters: number;
    products: number;
    members: number;
    attendances: number;
  };
}

@Injectable()
export class CloudVisorService implements OnModuleInit {
  private readonly logger = new Logger(CloudVisorService.name);
  private enabled = false;
  private syncing = false;
  private projectId: string | null = null;
  private cachedGymId: string | null = null;
  private lastSyncAt: string | null = null;
  private lastError: string | null = null;
  private lastCounts = {
    sales: 0,
    payments: 0,
    cashRegisters: 0,
    products: 0,
    members: 0,
    attendances: 0,
  };

  constructor(private readonly dataSource: DataSource) {}

  onModuleInit(): void {
    this.initFirebaseAdmin();
    if (this.enabled) {
      // Primera sincronización 12s después del arranque para no retrasar el boot local
      setTimeout(() => {
        this.syncAll().catch((err) => {
          this.logger.warn(`Error en sincronización inicial CloudVisor: ${err?.message || err}`);
        });
      }, 12000);
    }
  }

  private resolveServiceAccountPath(): string | null {
    const candidates = [
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
      path.join(process.cwd(), 'firebase-service-account.json'),
      path.join(__dirname, '..', '..', '..', 'firebase-service-account.json'),
    ].filter((p): p is string => Boolean(p && p.trim()));

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private initFirebaseAdmin(): void {
    try {
      const jsonPath = this.resolveServiceAccountPath();
      if (!jsonPath) {
        this.logger.warn(
          'CloudVisor inactivo: no se encontró firebase-service-account.json. El backend local seguirá operando normalmente.',
        );
        return;
      }

      const raw = fs.readFileSync(jsonPath, 'utf8');
      const serviceAccount = JSON.parse(raw);
      this.projectId = serviceAccount.project_id || null;

      if (!getApps().length) {
        initializeApp({
          credential: cert(serviceAccount),
        });
      }

      this.enabled = true;
      this.logger.log(`✅ CloudVisor conectado a Firebase (${this.projectId}) desde ${jsonPath}`);
    } catch (error: any) {
      this.enabled = false;
      this.lastError = error?.message || String(error);
      this.logger.error(`❌ Error inicializando Firebase Admin para CloudVisor: ${this.lastError}`);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getStatus(): CloudVisorStatus {
    return {
      enabled: this.enabled,
      syncing: this.syncing,
      gymId: this.cachedGymId,
      projectId: this.projectId,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      counts: { ...this.lastCounts },
    };
  }

  private async resolveGymId(): Promise<string> {
    if (process.env.SGGI_GYM_ID && process.env.SGGI_GYM_ID.trim()) {
      this.cachedGymId = process.env.SGGI_GYM_ID.trim();
      return this.cachedGymId;
    }
    if (this.cachedGymId) {
      return this.cachedGymId;
    }

    try {
      const settingsRepo = this.dataSource.getRepository(GymSettings);
      const settings = await settingsRepo.findOne({ where: {} });
      if (settings?.id) {
        this.cachedGymId = settings.id;
        return this.cachedGymId;
      }
    } catch (_) {}

    // Evitar colisiones entre instalaciones nuevas sin gym_settings: persistir un UUID único local
    const idFile = path.join(process.cwd(), '.sggi-gym-id');
    try {
      if (fs.existsSync(idFile)) {
        const saved = fs.readFileSync(idFile, 'utf8').trim();
        if (saved) {
          this.cachedGymId = saved;
          return this.cachedGymId;
        }
      }
      const generated = `gym_${crypto.randomUUID()}`;
      fs.writeFileSync(idFile, generated, 'utf8');
      this.cachedGymId = generated;
      return this.cachedGymId;
    } catch (_) {
      this.cachedGymId = `gym_${crypto.randomUUID()}`;
      return this.cachedGymId;
    }
  }

  private toIso(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
  }

  private async commitInBatches(
    db: Firestore,
    colPath: string,
    docs: Array<{ id: string; data: Record<string, any> }>,
  ): Promise<void> {
    if (!docs.length) return;
    const chunkSize = 400;
    for (let i = 0; i < docs.length; i += chunkSize) {
      const chunk = docs.slice(i, i + chunkSize);
      const batch = db.batch();
      for (const item of chunk) {
        const ref = db.doc(`${colPath}/${item.id}`);
        batch.set(ref, item.data, { merge: true });
      }
      await batch.commit();
    }
  }

  /**
   * Sincroniza un usuario de personal (admin / encargado / cajero / entrenador)
   * hacia Firebase Auth + colección users/{uid} cuando inicia sesión en SGGI 2.0.
   */
  async syncStaffUserAuth(user: User, plainPassword: string): Promise<void> {
    if (!this.enabled) return;
    if (!user?.email || user.role === UserRole.CLIENTE) return;
    if (!plainPassword || plainPassword.length < 6) return;

    try {
      const gymId = await this.resolveGymId();
      const auth = getAuth();
      const db = getFirestore();
      const email = user.email.trim().toLowerCase();
      const displayName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || email;

      let firebaseUser: UserRecord;
      try {
        firebaseUser = await auth.getUserByEmail(email);
        firebaseUser = await auth.updateUser(firebaseUser.uid, {
          password: plainPassword,
          displayName,
          disabled: !user.isActive,
        });
      } catch (err: any) {
        if (err?.code === 'auth/user-not-found') {
          firebaseUser = await auth.createUser({
            email,
            password: plainPassword,
            displayName,
            disabled: !user.isActive,
          });
        } else {
          throw err;
        }
      }

      await db.doc(`users/${firebaseUser.uid}`).set(
        {
          uid: firebaseUser.uid,
          localUserId: user.id,
          email,
          nombre: displayName,
          rol: user.role,
          gymId,
          gymIds: FieldValue.arrayUnion(gymId),
          isActive: user.isActive,
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      );

      this.logger.log(`🔑 Usuario ${email} (${user.role}) sincronizado con Firebase Auth para Visor Web.`);

      if (!this.lastSyncAt) {
        this.syncAll().catch(() => {});
      }
    } catch (error: any) {
      this.logger.warn(`⚠️ No se pudo sincronizar usuario ${user.email} en Firebase Auth: ${error?.message || error}`);
    }
  }

  /**
   * Sincronización automática cada 5 minutos hacia Firestore (solo lectura para el Visor Web).
   */
  @Cron('*/5 * * * *')
  async scheduledSync(): Promise<void> {
    if (!this.enabled) return;
    await this.syncAll();
  }

  async syncAll(): Promise<CloudVisorStatus> {
    if (!this.enabled) {
      return this.getStatus();
    }
    if (this.syncing) {
      return this.getStatus();
    }

    this.syncing = true;
    try {
      const db = getFirestore();
      const gymId = await this.resolveGymId();
      const now = new Date();
      const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

      const settingsRepo = this.dataSource.getRepository(GymSettings);
      const saleRepo = this.dataSource.getRepository(Sale);
      const paymentRepo = this.dataSource.getRepository(Payment);
      const cashRepo = this.dataSource.getRepository(CashRegister);
      const productRepo = this.dataSource.getRepository(Product);
      const memberRepo = this.dataSource.getRepository(Member);
      const attendanceRepo = this.dataSource.getRepository(Attendance);

      const [settings, sales, payments, cashRegisters, products, members, attendances] = await Promise.all([
        settingsRepo.findOne({ where: {} }),
        saleRepo.find({
          where: { createdAt: MoreThanOrEqual(ninetyDaysAgo) },
          relations: ['items', 'items.product', 'member'],
          order: { createdAt: 'DESC' },
          take: 1000,
        }),
        paymentRepo.find({
          where: { createdAt: MoreThanOrEqual(ninetyDaysAgo) },
          order: { createdAt: 'DESC' },
          take: 1000,
        }),
        cashRepo.find({
          relations: ['user'],
          order: { createdAt: 'DESC' },
          take: 60,
        }),
        productRepo.find({
          order: { name: 'ASC' },
          take: 1000,
        }),
        memberRepo.find({
          relations: ['user', 'memberships', 'memberships.membership'],
          order: { createdAt: 'DESC' },
          take: 1500,
        }),
        attendanceRepo.find({
          where: { visitDate: MoreThanOrEqual(thirtyDaysAgo) },
          relations: ['member', 'member.user', 'employee'],
          order: { visitDate: 'DESC' },
          take: 1000,
        }),
      ]);

      // 1. Ventas POS
      const saleDocs = sales.map((s) => {
        const itemsList = (s.items || []).map((it) => ({
          productId: it.productId,
          productName: it.product?.name || 'Producto',
          quantity: Number(it.quantity) || 0,
          unitPrice: Number(it.unitPrice) || 0,
          unitCost: Number(it.product?.cost) || 0,
          subtotal: (Number(it.quantity) || 0) * (Number(it.unitPrice) || 0),
        }));
        const estimatedCost = itemsList.reduce((acc, it) => acc + it.unitCost * it.quantity, 0);
        const customerName =
          s.customerName ||
          (s.member ? `${s.member.firstName || ''} ${s.member.lastName || ''}`.trim() : '') ||
          'Cliente Mostrador';

        return {
          id: s.id,
          data: {
            id: s.id,
            customerName,
            totalAmount: Number(s.totalAmount) || 0,
            discount: Number(s.discount) || 0,
            estimatedCost,
            paymentMethod: s.paymentMethod || 'cash',
            status: s.status || 'completed',
            notes: s.notes || '',
            cashRegisterId: s.cashRegisterId || null,
            itemsCount: itemsList.reduce((acc, it) => acc + it.quantity, 0),
            itemsSummary: itemsList.map((it) => `${it.productName} x${it.quantity}`).join(', '),
            items: itemsList,
            createdAt: this.toIso(s.createdAt),
          },
        };
      });

      // 2. Cobros / Pagos de Membresías
      const paymentDocs = payments.map((p) => ({
        id: p.id,
        data: {
          id: p.id,
          amount: Number(p.amount) || 0,
          discount: Number(p.discount) || 0,
          tax: Number(p.tax) || 0,
          paymentMethod: p.paymentMethod || 'cash',
          status: p.status || 'completed',
          paymentType: p.paymentType || 'membership',
          description: p.description || '',
          reference: p.reference || p.transactionId || '',
          notes: p.notes || '',
          cashRegisterId: p.cashRegisterId || null,
          paymentDate: this.toIso(p.paymentDate) || this.toIso(p.createdAt),
          createdAt: this.toIso(p.createdAt),
        },
      }));

      // 3. Cajas / Turnos
      const cashDocs = cashRegisters.map((c) => ({
        id: c.id,
        data: {
          id: c.id,
          userName: c.user
            ? `${c.user.firstName || ''} ${c.user.lastName || ''}`.trim() || c.user.email
            : 'Cajero',
          registerDate: this.toIso(c.registerDate),
          openingAmount: Number(c.openingAmount) || 0,
          closingAmount: c.closingAmount != null ? Number(c.closingAmount) : null,
          expectedClosure: c.expectedClosure != null ? Number(c.expectedClosure) : null,
          difference: c.difference != null ? Number(c.difference) : null,
          isOpen: Boolean(c.isOpen),
          createdAt: this.toIso(c.createdAt),
          closedAt: this.toIso(c.closedAt),
        },
      }));

      // 4. Productos / Inventario
      const productDocs = products.map((pr) => ({
        id: pr.id,
        data: {
          id: pr.id,
          name: pr.name || '',
          sku: pr.sku || '',
          category: pr.category || 'General',
          price: Number(pr.price) || 0,
          cost: pr.cost != null ? Number(pr.cost) : 0,
          stock: Number(pr.quantityAvailable) || 0,
          minStock: pr.minStockLevel != null ? Number(pr.minStockLevel) : 10,
          isActive: Boolean(pr.isActive),
          updatedAt: this.toIso(pr.updatedAt),
        },
      }));

      // 5. Socios y Membresías
      const todayIso = now.toISOString().slice(0, 10);
      let activeMembersCount = 0;
      const memberDocs = members.map((m) => {
        const sortedMems = [...(m.memberships || [])].sort((a, b) => {
          const da = this.toIso(a.endDate) || '';
          const db2 = this.toIso(b.endDate) || '';
          return db2.localeCompare(da);
        });
        const latest = sortedMems[0];
        const endIso = latest ? (this.toIso(latest.endDate) || '').slice(0, 10) : null;
        const isMemActive = Boolean(latest && latest.isActive && (!endIso || endIso >= todayIso));
        if (isMemActive) activeMembersCount++;

        const fullName = m.user
          ? `${m.user.firstName || ''} ${m.user.lastName || ''}`.trim() || m.user.email
          : m.memberCode || 'Socio';

        return {
          id: m.id,
          data: {
            id: m.id,
            memberCode: m.memberCode || '',
            name: fullName,
            email: m.user?.email || '',
            phone: m.user?.phone || '',
            creditBalance: Number(m.creditBalance) || 0,
            membershipName: latest?.membership?.name || 'Sin membresía',
            membershipEndDate: endIso,
            membershipStatus: isMemActive ? 'active' : latest ? 'expired' : 'none',
            lastVisit: this.toIso(m.lastVisit),
            createdAt: this.toIso(m.createdAt),
          },
        };
      });

      // 6. Asistencias (últimos 30 días)
      const attendanceDocs = attendances.map((a) => {
        let personName = 'Visitante';
        if (a.attendanceType === 'employee' && a.employee) {
          personName = `${a.employee.firstName || ''} ${a.employee.lastName || ''}`.trim() || a.employee.email || 'Empleado';
        } else if (a.member?.user) {
          personName = `${a.member.user.firstName || ''} ${a.member.user.lastName || ''}`.trim() || a.member.memberCode || 'Socio';
        } else if (a.member?.memberCode) {
          personName = a.member.memberCode;
        }

        return {
          id: a.id,
          data: {
            id: a.id,
            personName,
            attendanceType: a.attendanceType || 'member',
            visitDate: this.toIso(a.visitDate),
            status: a.status || 'accepted',
            rejectionReason: a.rejectionReason || '',
          },
        };
      });

      const todayAttendancesCount = attendanceDocs.filter(
        (a) => a.data.visitDate && String(a.data.visitDate).slice(0, 10) === todayIso && a.data.status === 'accepted',
      ).length;

      const openCash = cashDocs.find((c) => c.data.isOpen)?.data || null;

      // Guardar documento raíz del gimnasio
      await db.doc(`gyms/${gymId}`).set(
        {
          gymId,
          gymName: settings?.gymName || 'SGGI 2.0 Gimnasio',
          rnc: settings?.rnc || '',
          phone: settings?.phone || '',
          address: settings?.address || '',
          email: settings?.email || '',
          currency: 'DOP',
          totalMembers: memberDocs.length,
          activeMembers: activeMembersCount,
          todayAttendances: todayAttendancesCount,
          openCashRegister: openCash,
          lastSyncAt: now.toISOString(),
        },
        { merge: true },
      );

      // Subir subcolecciones en lotes
      await Promise.all([
        this.commitInBatches(db, `gyms/${gymId}/sales`, saleDocs),
        this.commitInBatches(db, `gyms/${gymId}/payments`, paymentDocs),
        this.commitInBatches(db, `gyms/${gymId}/cash_registers`, cashDocs),
        this.commitInBatches(db, `gyms/${gymId}/products`, productDocs),
        this.commitInBatches(db, `gyms/${gymId}/members`, memberDocs),
        this.commitInBatches(db, `gyms/${gymId}/attendances`, attendanceDocs),
      ]);

      this.lastSyncAt = now.toISOString();
      this.lastError = null;
      this.lastCounts = {
        sales: saleDocs.length,
        payments: paymentDocs.length,
        cashRegisters: cashDocs.length,
        products: productDocs.length,
        members: memberDocs.length,
        attendances: attendanceDocs.length,
      };

      this.logger.log(
        `☁️ CloudVisor sincronizado (${gymId}): ${saleDocs.length} ventas, ${paymentDocs.length} pagos, ${cashDocs.length} cajas, ${productDocs.length} productos, ${memberDocs.length} socios, ${attendanceDocs.length} asistencias.`,
      );
    } catch (error: any) {
      this.lastError = error?.message || String(error);
      this.logger.error(`❌ Error sincronizando CloudVisor: ${this.lastError}`);
    } finally {
      this.syncing = false;
    }

    return this.getStatus();
  }
}
