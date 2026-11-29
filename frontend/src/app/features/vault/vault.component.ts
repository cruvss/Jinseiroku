import { Component, OnInit, inject, signal, computed, ViewChild, ElementRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, FormGroup, FormsModule, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatCardModule } from '@angular/material/card';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatDatepickerModule } from '@angular/material/datepicker';
import { MatNativeDateModule } from '@angular/material/core';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatChipsModule } from '@angular/material/chips';
import { MatDividerModule } from '@angular/material/divider';
import { MatTooltipModule } from '@angular/material/tooltip';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../environments/environment';
import { CryptoService } from '../../core/services/crypto.service';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { AuthService } from '../../core/services/auth.service';
import { ApiResponse, VaultParamsResponse } from '../../core/models/user.model';

interface DocumentMetadata {
  id: string;
  fileNameEncrypted: string;
  category: string;
  encryptedDek: string;
  fileSizeBytes: number;
  mimeType: string;
  expiryDate?: string;
  // decrypted locally
  decryptedName?: string;
  // metadata fields (local only until PATCH endpoint exists)
  localNotes?: string;
  localTags?: string;
}

/** Returns a Material icon name fitting a MIME type or file extension. */
function fileIcon(doc: DocumentMetadata): string {
  const name = (doc.decryptedName || '').toLowerCase();
  const mime = (doc.mimeType || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'picture_as_pdf';
  if (mime.startsWith('video/')) return 'videocam';
  if (mime.startsWith('audio/')) return 'audiotrack';
  if (name.endsWith('.zip') || name.endsWith('.rar') || name.endsWith('.7z')) return 'folder_zip';
  if (name.endsWith('.xls') || name.endsWith('.xlsx') || name.endsWith('.csv')) return 'table_chart';
  if (name.endsWith('.doc') || name.endsWith('.docx')) return 'description';
  if (name.endsWith('.ppt') || name.endsWith('.pptx')) return 'slideshow';
  return 'insert_drive_file';
}

const CATEGORY_ICONS: Record<string, string> = {
  Documents:   'folder',
  Credentials: 'lock',
  Finance:     'account_balance',
  Personal:    'person',
  Others:      'more_horiz',
};

@Component({
  selector: 'app-vault',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ReactiveFormsModule,
    MatCardModule,
    MatButtonModule,
    MatIconModule,
    MatFormFieldModule,
    MatInputModule,
    MatSelectModule,
    MatDatepickerModule,
    MatNativeDateModule,
    MatProgressSpinnerModule,
    MatSnackBarModule,
    MatChipsModule,
    MatDividerModule,
    MatTooltipModule,
  ],
  templateUrl: 'vault.component.html',
  styleUrls: ['vault.component.scss']
})
export class VaultComponent implements OnInit {
  @ViewChild('fileInput') fileInputRef!: ElementRef<HTMLInputElement>;

  private http = inject(HttpClient);
  private fb = inject(FormBuilder);
  protected cryptoService = inject(CryptoService);
  private authService = inject(AuthService);
  private snackBar = inject(MatSnackBar);

  // ── Forms ──────────────────────────────────────────────────────────
  unlockForm: FormGroup = this.fb.group({
    password: ['', [Validators.required]]
  });

  uploadForm: FormGroup = this.fb.group({
    category:       ['Documents', Validators.required],
    customFileName: [''],
    expiryDate:     [null],
    notes:          ['']
  });

  // ── State signals ──────────────────────────────────────────────────
  selectedFile   = signal<File | null>(null);
  documents      = signal<DocumentMetadata[]>([]);
  isLoading      = signal(false);
  isUploading    = signal(false);
  isDragging     = signal(false);
  selectedDoc    = signal<DocumentMetadata | null>(null);
  isSavingMeta   = signal(false);
  expandedCategories = signal<Set<string>>(new Set(['Documents', 'Personal']));

  // ── Derived state ──────────────────────────────────────────────────
  categories = ['Documents', 'Credentials', 'Finance', 'Personal', 'Others'];

  /** Documents grouped by category, in canonical order. */
  groupedDocs = computed<{ category: string; icon: string; docs: DocumentMetadata[] }[]>(() => {
    const map = new Map<string, DocumentMetadata[]>();
    for (const cat of this.categories) map.set(cat, []);
    for (const doc of this.documents()) {
      const cat = doc.category || 'Others';
      if (!map.has(cat)) map.set(cat, []);
      map.get(cat)!.push(doc);
    }
    return [...map.entries()]
      .filter(([, docs]) => docs.length > 0)
      .map(([category, docs]) => ({
        category,
        icon: CATEGORY_ICONS[category] ?? 'folder',
        docs,
      }));
  });

  /** Expose the fileIcon helper to the template. */
  fileIcon = fileIcon;

  // ── Lifecycle ──────────────────────────────────────────────────────
  ngOnInit() {
    if (this.cryptoService.hasActiveSession()) {
      this.loadDocuments();
    }
  }

  // ── Vault unlock ───────────────────────────────────────────────────
  async onUnlock() {
    if (this.unlockForm.invalid) return;
    this.isLoading.set(true);
    try {
      const email = localStorage.getItem('user_email') || '';
      this.http.get<ApiResponse<VaultParamsResponse>>(`${environment.apiUrl}/auth/salt?email=${email}`).subscribe({
        next: async (res) => {
          const params = res.data;
          const password = this.unlockForm.value.password;
          await this.cryptoService.initializeSession(password, params.encryptionSalt);

          if (params.encryptedKekVerification) {
            const isCorrect = await this.cryptoService.verifyKek(params.encryptedKekVerification);
            if (!isCorrect) {
              this.cryptoService.clearSession();
              this.isLoading.set(false);
              this.snackBar.open('Incorrect master password.', 'Close', { duration: 5000 });
              return;
            }
          } else {
            try {
              const verification = await this.cryptoService.generateKekVerification();
              this.authService.saveKekVerification(verification).subscribe({
                next: () => console.log('KEK verification generated and saved successfully for legacy/first unlock'),
                error: (err) => console.error('Failed to save KEK verification for legacy/first unlock', err)
              });
            } catch (e) {
              console.error('Failed to auto-generate KEK verification', e);
            }
          }

          this.loadDocuments();
        },
        error: () => {
          this.isLoading.set(false);
          this.snackBar.open('Failed to retrieve security credentials.', 'Close', { duration: 5000 });
        }
      });
    } catch (e) {
      this.snackBar.open('Error deriving encryption keys.', 'Close', { duration: 5000 });
      this.isLoading.set(false);
    }
  }

  // ── File selection & drag-drop ─────────────────────────────────────
  onFileSelected(e: Event) {
    const input = e.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this._setFile(input.files[0]);
    }
  }

  onDragOver(e: DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(e: DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.isDragging.set(false);
  }

  onDrop(e: DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.isDragging.set(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) this._setFile(file);
  }

  private _setFile(file: File) {
    this.selectedFile.set(file);
    // Pre-fill custom name with file's original name (user can edit)
    const withoutExt = file.name.replace(/\.[^/.]+$/, '');
    const ext = file.name.includes('.') ? '.' + file.name.split('.').pop() : '';
    this.uploadForm.patchValue({ customFileName: withoutExt + ext });
  }

  clearFile() {
    this.selectedFile.set(null);
    this.uploadForm.patchValue({ customFileName: '' });
    if (this.fileInputRef?.nativeElement) {
      this.fileInputRef.nativeElement.value = '';
    }
  }

  // ── Upload ─────────────────────────────────────────────────────────
  async onUpload() {
    if (!this.selectedFile() || !this.cryptoService.hasActiveSession()) return;
    this.isUploading.set(true);

    try {
      const file = this.selectedFile()!;
      const customName = (this.uploadForm.value.customFileName || '').trim() || file.name;

      // 1. Generate DEK
      const dek = await this.cryptoService.generateDEK();

      // 2. Encrypt file bytes
      const fileBytes = await file.arrayBuffer();
      const encryptedFile = await this.cryptoService.encryptFile(fileBytes, dek);

      // 3. Encrypt metadata (custom or original name)
      const encryptedNameObj = await this.cryptoService.encryptText(customName, dek);
      const namePayload = `${encryptedNameObj.iv}:${encryptedNameObj.ciphertext}`;

      // 4. Wrap DEK with session KEK
      const wrappedDek = await this.cryptoService.wrapDEK(dek);

      // 5. Build multipart request
      const formData = new FormData();
      const ivBytes = encryptedFile.iv;
      const combinedBlob = new Blob([ivBytes as BufferSource, encryptedFile.ciphertext], { type: 'application/octet-stream' });

      formData.append('file', combinedBlob, 'encrypted.bin');
      formData.append('fileNameEncrypted', namePayload);
      formData.append('category', this.uploadForm.value.category);
      formData.append('encryptedDek', wrappedDek);
      if (this.uploadForm.value.expiryDate) {
        formData.append('expiryDate', this.uploadForm.value.expiryDate.toISOString().split('T')[0]);
      }

      this.http.post(`${environment.apiUrl}/vault/documents`, formData).subscribe({
        next: () => {
          this.isUploading.set(false);
          this.snackBar.open('Document encrypted & uploaded!', 'Close', { duration: 3000 });
          // Reset everything
          this.clearFile();
          this.uploadForm.reset({ category: 'Documents' });
          this.loadDocuments();
        },
        error: (err) => {
          this.isUploading.set(false);
          const errorMsg = err.error?.message || 'Upload failed.';
          this.snackBar.open(errorMsg, 'Close', { duration: 6000 });
        }
      });

    } catch (e) {
      console.error(e);
      this.isUploading.set(false);
      this.snackBar.open('Encryption/Upload process failed.', 'Close', { duration: 5000 });
    }
  }

  // ── Load documents ─────────────────────────────────────────────────
  loadDocuments() {
    this.isLoading.set(true);
    this.http.get<{ data: { content: DocumentMetadata[] } }>(`${environment.apiUrl}/vault/documents`).subscribe({
      next: async (res) => {
        const docs = res.data.content;
        for (const doc of docs) {
          try {
            const dek = await this.cryptoService.unwrapDEK(doc.encryptedDek);
            const [ivBase64, nameCipherBase64] = doc.fileNameEncrypted.split(':');
            doc.decryptedName = await this.cryptoService.decryptText(nameCipherBase64, dek, ivBase64);
          } catch (e) {
            doc.decryptedName = '[Decryption Failed]';
          }
        }
        this.documents.set(docs);
        this.isLoading.set(false);
      },
      error: () => this.isLoading.set(false)
    });
  }

  // ── Category folder toggle ─────────────────────────────────────────
  toggleCategory(category: string) {
    const current = new Set(this.expandedCategories());
    if (current.has(category)) {
      current.delete(category);
    } else {
      current.add(category);
    }
    this.expandedCategories.set(current);
  }

  isCategoryExpanded(category: string): boolean {
    return this.expandedCategories().has(category);
  }

  // ── Metadata panel ─────────────────────────────────────────────────
  openMetadata(doc: DocumentMetadata) {
    if (this.selectedDoc()?.id === doc.id) {
      // Toggle off if same doc clicked
      this.selectedDoc.set(null);
      return;
    }
    this.selectedDoc.set(doc);
  }

  closeMetadata() {
    this.selectedDoc.set(null);
  }

  saveMetadata() {
    const doc = this.selectedDoc();
    if (!doc) return;
    this.isSavingMeta.set(true);

    // TODO: call PATCH /vault/documents/:id with encrypted notes/tags once backend endpoint is ready
    this.http.patch(`${environment.apiUrl}/vault/documents/${doc.id}`, {
      notes: doc.localNotes || '',
      tags:  doc.localTags  || '',
    }).subscribe({
      next: () => {
        this.isSavingMeta.set(false);
        this.snackBar.open('Metadata saved!', 'Close', { duration: 3000 });
      },
      error: () => {
        this.isSavingMeta.set(false);
        this.snackBar.open('Could not save metadata (endpoint not yet available).', 'Close', { duration: 4000 });
      }
    });
  }

  // ── Download & Delete ─────────────────────────────────────────────
  async downloadFile(doc: DocumentMetadata) {
    this.isLoading.set(true);
    this.http.get(`${environment.apiUrl}/vault/documents/${doc.id}/download`, { responseType: 'arraybuffer' }).subscribe({
      next: async (buffer) => {
        try {
          const dek = await this.cryptoService.unwrapDEK(doc.encryptedDek);
          const iv = new Uint8Array(buffer.slice(0, 12));
          const ciphertext = buffer.slice(12);
          const decryptedBytes = await this.cryptoService.decryptFile(ciphertext, dek, iv);
          const blob = new Blob([decryptedBytes], { type: doc.mimeType || 'application/octet-stream' });
          const url = window.URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = doc.decryptedName || 'decrypted-file';
          link.click();
          window.URL.revokeObjectURL(url);
        } catch (e) {
          this.snackBar.open('Decryption failed.', 'Close', { duration: 4000 });
        }
        this.isLoading.set(false);
      },
      error: () => {
        this.isLoading.set(false);
        this.snackBar.open('Download failed.', 'Close', { duration: 4000 });
      }
    });
  }

  deleteFile(doc: DocumentMetadata) {
    if (!confirm('Are you sure you want to permanently delete this document?')) return;
    if (this.selectedDoc()?.id === doc.id) this.selectedDoc.set(null);
    this.isLoading.set(true);
    this.http.delete(`${environment.apiUrl}/vault/documents/${doc.id}`).subscribe({
      next: () => this.loadDocuments(),
      error: () => {
        this.isLoading.set(false);
        this.snackBar.open('Delete failed.', 'Close', { duration: 4000 });
      }
    });
  }

  formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
}