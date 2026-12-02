/**
 * Submit Exam API
 * POST /api/ujian/[id]/submit - Submit exam answers and calculate score
 */

import { getDB } from '@/lib/db';
import { requireRole, authErrorResponse } from '@/lib/auth';
import { apiResponse, apiError } from '@/lib/utils';
import { upsertJawabanBatch, finalizeAndScoreSession } from '@/lib/examScoring';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function POST(request, { params }) {
  try {
    const user = await requireRole(request, 'siswa');
    const { id } = await params;
    const body = await request.json();
    const { sesi_id, jawaban, force } = body;

    if (!sesi_id) {
      return apiError('Sesi ID wajib diisi', 400);
    }

    const db = getDB();

    // Verify session
    const sesi = await db.getOne(
      'SELECT * FROM sesi_ujian WHERE id = ? AND siswa_id = ? AND ujian_id = ?',
      [sesi_id, user.id, id]
    );

    if (!sesi) {
      return apiError('Sesi ujian tidak ditemukan', 404);
    }

    if (sesi.status === 'selesai' && !force) {
      return apiError('Ujian sudah dikumpulkan', 403);
    }

    if (sesi.status === 'ditangguhkan' && !force) {
      return apiError('Sesi ujian sedang ditangguhkan oleh pengawas. Silakan minta pemulihan terlebih dahulu sebelum mengumpulkan.', 403);
    }

    // Save final answers in parallel batch
    if (jawaban && Array.isArray(jawaban) && jawaban.length > 0) {
      await upsertJawabanBatch(db, sesi_id, jawaban);
    }

    const hasil = await finalizeAndScoreSession(db, { sesiId: sesi_id, ujianId: id });

    return apiResponse({
      success: true,
      hasil,
    });
  } catch (error) {
    if (error.message === 'UNAUTHORIZED' || error.message === 'FORBIDDEN') {
      return authErrorResponse(error);
    }
    console.error('Submit exam error:', error);
    return apiError('Gagal mengumpulkan ujian', 500);
  }
}
