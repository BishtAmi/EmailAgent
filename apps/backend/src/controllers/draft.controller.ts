import { Request, Response } from 'express';

import { prisma } from '../config/db';

import { isGmailRejection, sendEmail } from '../services/gmail.services';

export async function approveDraft(
  req: Request,
  res: Response
) {
  const { id } = req.params;

  const draft =
    await prisma.draft.findUnique({
      where: {
        id: id as string,
      },
      include: {
        email: true,
      },
    });

  if (!draft) {
    return res.status(404).json({
      error: 'Draft not found',
    });
  }

  if (draft.sent) return res.json({ success: true });

  // Claim delivery before contacting Gmail. A timeout can mean Gmail accepted
  // the message, so an approved but unsent row needs manual reconciliation.
  const claim = await prisma.draft.updateMany({
    where: { id: draft.id, approved: false, sent: false },
    data: { approved: true },
  });
  if (!claim.count) {
    return res.status(409).json({ error: 'Delivery in progress or awaiting verification' });
  }

  const sender = draft.email.sender;

  const emailMatch =
    sender.match(/<(.+)>/);

  const to =
    emailMatch?.[1] || sender;

  try {
    await sendEmail(to, `Re: ${draft.email.subject}`, draft.content);
  } catch (error) {
    if (isGmailRejection(error)) {
      await prisma.draft.updateMany({
        where: { id: draft.id, approved: true, sent: false },
        data: { approved: false },
      });
    }
    throw error;
  }

  await prisma.draft.update({
    where: {
      id: id as string,
    },
    data: {
      sent: true,
    },
  });

  res.json({
    success: true,
  });
}
