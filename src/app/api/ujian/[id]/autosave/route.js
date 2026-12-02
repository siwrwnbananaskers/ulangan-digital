/**
 * Autosave API
 * POST /api/ujian/[id]/autosave - Save answers periodically
 */

import { getDB } from '@/lib/db';
import { requireRole, authErrorResponse } from '@/lib/auth';
import { apiResponse, apiError, parseWaktuWIB } from '@/lib/utils';
import { upsertJawabanBatch } from '@/lib/examScoring';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function POST(request, { params }) {
  try {
    const user = await requireRole(request, 'siswa');
    const { id } = await params;
    const body = await request.json();
    const { sesi_id, jawaban } = body;

    if (!sesi_id || !Array.isArray(jawaban)) {
      return apiError('Data tidak lengkap', 400);
    }

    const db = getDB();

    // Verify session belongs to user and is active
    const sesi = await db.getOne(
      'SELECT * FROM sesi_ujian WHERE id = ? AND siswa_id = ? AND ujian_id = ?',
      [sesi_id, user.id, id]
    );

    if (!sesi) {
      return apiError('Sesi ujian tidak ditemukan', 404);
    }

    if (sesi.status === 'ditangguhkan') {
      return apiResponse(
        {
          error: 'Sesi ujian sedang ditangguhkan oleh pengawas',
          sesi_status: 'ditangguhkan',
          jumlah_pelanggaran: Number(sesi.jumlah_pelanggaran) || 0,
        },
        403
      );
    }

    if (sesi.status !== 'berlangsung') {
      return apiResponse(
        {
          error: 'Sesi ujian sudah berakhir',
          sesi_status: sesi.status || 'selesai',
        },
        403
      );
    }

    // Check if time is still valid (normalize SQLite UTC waktu_mulai & WIB jadwal_selesai)
    const ujian = await db.getOne('SELECT durasi_menit, jadwal_selesai FROM ujian WHERE id = ?', [id]);
    let waktuMulaiStr = String(sesi.waktu_mulai || '').trim().replace(' ', 'T');
    if (waktuMulaiStr && !waktuMulaiStr.endsWith('Z') && !/[+-]\d{2}:?\d{2}$/.test(waktuMulaiStr)) {
      waktuMulaiStr += 'Z';
    }
    const mulaiMs = new Date(waktuMulaiStr).getTime();
    const batasDurasiMs = (isNaN(mulaiMs) ? Date.now() : mulaiMs) + (Number(ujian?.durasi_menit) || 60) * 60 * 1000;
    const jadwalSelesaiMs = parseWaktuWIB(ujian?.jadwal_selesai);
    const batasAkhirMs = isNaN(jadwalSelesaiMs) ? batasDurasiMs : Math.min(batasDurasiMs, jadwalSelesaiMs);

    if (Date.now() > batasAkhirMs + 60 * 1000) {
      return apiError('Waktu ujian sudah habis', 403);
    }

    const savedCount = await upsertJawabanBatch(db, sesi_id, jawaban);

    return apiResponse({
      success: true,
      server_time: new Date().toISOString(),
      saved_count: savedCount,
      sesi_status: sesi.status,
      jumlah_pelanggaran: Number(sesi.jumlah_pelanggaran) || 0,
    });
  } catch (error) {
    if (error.message === 'UNAUTHORIZED' || error.message === 'FORBIDDEN') {
      return authErrorResponse(error);
    }
    console.error('Autosave error:', error);
    return apiError('Gagal menyimpan jawaban', 500);
  }
}
