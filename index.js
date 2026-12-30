require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const PDFParser = require('pdf2json');
const mammoth = require('mammoth');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

// Store file in memory (no disk writes needed)
const upload = multer({
  storage: multer.memoryStorage(),
});

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// If one model is busy, out of quota or unavailable, try the next one.
const MODELS = [process.env.GEMINI_MODEL, 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'].filter(Boolean);

async function generate(systemInstruction, input) {
  let last;
  for (const name of [...new Set(MODELS)]) {
    try {
      const model = genAI.getGenerativeModel({ model: name, systemInstruction }, { timeout: 45000 });
      const result = await model.generateContent(input);
      return result.response.text();
    } catch (error) {
      console.error(`Gemini ${name} failed:`, error.status || '', error.message);
      last = error;
    }
  }
  throw last;
}

function explain(error) {
  if (error.status === 429) return 'The tutor has hit its usage limit. Please try again in a minute.';
  if (error.status === 400 || error.status === 401 || error.status === 403) return `The AI key or request was rejected (code ${error.status}).`;
  return `The AI service is not responding (code ${error.status || 'timeout'}). Please try again.`;
}

// The site sends a list; the upload form sends the same list as text.
function readList(value) {
  if (Array.isArray(value)) return value;
  try {
    return JSON.parse(value || '[]');
  } catch {
    return [];
  }
}

app.get('/', (req, res) => {
  res.send('StudyAid backend is running');
});

// Temporary check: open /test in a browser to see whether Gemini answers. Remove once it works.
app.get('/test', async (req, res) => {
  const key = process.env.GEMINI_API_KEY || '';
  res.type('text/plain');
  if (!key) return res.send('PROBLEM: GEMINI_API_KEY is not set on this server.');
  try {
    const answer = await generate('Reply briefly.', 'Say OK');
    res.send(`WORKING. Gemini replied: ${answer}`);
  } catch (error) {
    const reason = String(error.message).split(key).join('[key]');
    res.send(`PROBLEM (code ${error.status || 'none'}): ${reason}`);
  }
});

// Text question endpoint (existing)
app.post('/api/ask', async (req, res) => {
  try {
    const { question, persona, weakTopics: weakTopicsRaw, subject, mode } = req.body;
    const weakTopics = readList(weakTopicsRaw);

    if (!question) {
      return res.status(400).json({ error: 'Question is required' });
    }

    const systemPrompt = buildSystemPrompt(persona, weakTopics, subject);

    const answer = await generate(systemPrompt, question);
    res.json({ answer });

  } catch (error) {
    console.error('Error calling Gemini:', error);
    res.status(500).json({ error: explain(error) });
  }
});

// Document upload endpoint (new)
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    const file = req.file;
    const { question, persona, weakTopics: weakTopicsRaw, subject, mode } = req.body;
    const weakTopics = readList(weakTopicsRaw);

    if (!file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const mimeType = file.mimetype;
    let extractedText = '';
    let isImage = false;

    // Extract content based on file type
  if (mimeType === 'application/pdf') {
  extractedText = await new Promise((resolve, reject) => {
    const pdfParser = new PDFParser();
    pdfParser.on('pdfParser_dataReady', (pdfData) => {
      const text = pdfData.Pages
        .map(page => page.Texts
          .map(t => decodeURIComponent(t.R[0].T))
          .join(' '))
        .join('\n');
      resolve(text);
    });
    pdfParser.on('pdfParser_dataError', reject);
    pdfParser.parseBuffer(file.buffer);
  });
} else if (
      mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      mimeType === 'application/msword'
    ) {
      const result = await mammoth.extractRawText({ buffer: file.buffer });
      extractedText = result.value;
    } else if (mimeType === 'text/plain') {
      extractedText = file.buffer.toString('utf-8');
    } else if (mimeType.startsWith('image/')) {
      isImage = true;
    } else {
      return res.status(400).json({ error: 'Unsupported file type' });
    }

    const systemPrompt = buildSystemPrompt(persona, weakTopics, subject);
    let answer;

    if (isImage) {
      // Send image directly to Gemini vision
      const imageData = {
        inlineData: {
          data: file.buffer.toString('base64'),
          mimeType: mimeType,
        },
      };

      const prompt = mode === 'summarize'
        ? 'Please summarize the content of this image in detail, extracting any text, diagrams, or key information visible.'
        : `Here is an image the student uploaded. Based on what you see in it, answer this question: ${question}`;

      answer = await generate(systemPrompt, [prompt, imageData]);

    } else {
      // Text-based documents
      if (extractedText.trim().length === 0) {
        return res.status(400).json({ error: 'Could not extract text from this file. It may be a scanned PDF or empty document.' });
      }

      const MAX_CHARS = 50000;
      const truncated = extractedText.length > MAX_CHARS;
      const docContent = extractedText.slice(0, MAX_CHARS);

      const prompt = mode === 'summarize'
        ? `Here is the content of a document the student uploaded${truncated ? ' (truncated due to length)' : ''}:\n\n${docContent}\n\nPlease provide a clear, structured summary of this document. Cover the main topics, key points, and any important details.`
        : `Here is the content of a document the student uploaded${truncated ? ' (truncated due to length)' : ''}:\n\n${docContent}\n\nBased on this document, please answer the following question: ${question}`;

      answer = await generate(systemPrompt, prompt);
    }

    res.json({
      answer,
      fileName: file.originalname,
      fileSize: file.size,
    });

  } catch (error) {
    console.error('Error processing upload:', error);
    res.status(500).json({ error: error.status ? explain(error) : 'Something went wrong processing your file' });
  }
});

function buildSystemPrompt(persona, weakTopics, subject) {
  let prompt = `You are StudyAid, an AI-powered study tutor. Your job is to explain concepts clearly and helpfully.`;

  if (persona) prompt += `\n\nTone and depth: ${persona}`;

  const topics = Array.isArray(weakTopics) ? weakTopics : [];
  if (topics.length > 0) {
    prompt += `\n\nThis student struggles with: ${topics.join(', ')}. Reinforce foundational concepts in these areas.`;
  }

  if (subject) prompt += `\n\nSubject context: ${subject}.`;
  prompt += `\n\nAlways structure your response clearly with steps, examples, or analogies where helpful. Be encouraging.`;

  return prompt;
}

app.listen(PORT, () => {
  console.log(`StudyAid backend listening on port ${PORT}`);
});