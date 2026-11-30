import { Injectable } from '@angular/core';
import { FirebaseApp, getApp, getApps, initializeApp } from 'firebase/app';
import type { Firestore, QueryDocumentSnapshot } from 'firebase/firestore';
import { Observable } from 'rxjs';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { environment } from '../../../environments/environments';
import type { CreatePromptInput, Prompt, UpdatePromptInput } from '../models/prompt.model';

interface FirestoreRestValue {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
  timestampValue?: string;
  nullValue?: null;
  arrayValue?: { values?: FirestoreRestValue[] };
  mapValue?: { fields?: Record<string, FirestoreRestValue> };
}

interface FirestoreRestDocument {
  name: string;
  fields?: Record<string, FirestoreRestValue>;
}

@Injectable({
  providedIn: 'root'
})
export class PromptService {
  private readonly app: FirebaseApp = this.ensureApp();

  private firestore: Firestore | null = null;
  private firestoreModule?: typeof import('firebase/firestore');
  private readonly promptNavigationCache = new Map<string, Prompt>();

  prompts$(): Observable<Prompt[]> {
    return new Observable<Prompt[]>((subscriber) => {
      let unsubscribe: (() => void) | undefined;

      this.getFirestoreContext()
        .then(({ firestore, firestoreModule }) => {
          const collectionRef = firestoreModule.collection(firestore, 'prompts');
          const queryRef = firestoreModule.query(collectionRef, firestoreModule.orderBy('createdAt', 'desc'));

          unsubscribe = firestoreModule.onSnapshot(
            queryRef,
            (snapshot) => {
              const prompts = snapshot.docs
                .map((doc) => this.mapPrompt(doc, firestoreModule))
                .filter((prompt) => !prompt.isInvisible && !prompt.isPrivate); // Filter out invisible and private prompts
              subscriber.next(prompts);
            },
            (error) => subscriber.error(error)
          );
        })
        .catch((error) => subscriber.error(error));

      return () => unsubscribe?.();
    });
  }

  /**
   * Get prompts with pagination support (for infinite scroll on home page)
   * Returns the first 50 prompts and the last document snapshot for pagination
   */
  promptsWithPagination$(): Observable<{ prompts: Prompt[]; lastDoc: QueryDocumentSnapshot | null }> {
    return new Observable<{ prompts: Prompt[]; lastDoc: QueryDocumentSnapshot | null }>((subscriber) => {
      let unsubscribe: (() => void) | undefined;

      this.getFirestoreContext()
        .then(({ firestore, firestoreModule }) => {
          const collectionRef = firestoreModule.collection(firestore, 'prompts');
          const queryRef = firestoreModule.query(
            collectionRef,
            firestoreModule.orderBy('createdAt', 'desc'),
            firestoreModule.limit(50)
          );

          unsubscribe = firestoreModule.onSnapshot(
            queryRef,
            (snapshot) => {
              const prompts = snapshot.docs
                .map((doc) => this.mapPrompt(doc, firestoreModule))
                .filter((prompt) => !prompt.isInvisible && !prompt.isPrivate); // Filter out invisible and private prompts
              
              // Get the last document from the snapshot (before filtering) for pagination
              const lastDoc = snapshot.docs.length > 0 ? snapshot.docs[snapshot.docs.length - 1] : null;
              
              subscriber.next({ prompts, lastDoc: lastDoc as QueryDocumentSnapshot | null });
            },
            (error) => subscriber.error(error)
          );
        })
        .catch((error) => subscriber.error(error));

      return () => unsubscribe?.();
    });
  }

  /**
   * Get the document snapshot for a prompt ID (for pagination)
   * @param promptId The prompt ID
   * @returns The document snapshot if found, null otherwise
   */
  async getPromptDocumentSnapshot(promptId: string): Promise<QueryDocumentSnapshot | null> {
    const trimmedId = promptId?.trim();
    if (!trimmedId) {
      return null;
    }

    try {
      const { firestore, firestoreModule } = await this.getFirestoreContext();
      const docRef = firestoreModule.doc(firestore, 'prompts', trimmedId);
      const docSnap = await firestoreModule.getDoc(docRef);
      
      if (docSnap.exists()) {
        return docSnap as QueryDocumentSnapshot;
      }
      return null;
    } catch (error) {
      console.error('Failed to get prompt document snapshot', error);
      return null;
    }
  }

  /**
   * Load more prompts with pagination (for infinite scroll)
   * @param lastDoc The last document snapshot from the previous page
   * @param limit Number of prompts to load (default: 50)
   * @returns Promise with the prompts and the last document snapshot for next page
   */
  async loadMorePrompts(
    lastDoc?: QueryDocumentSnapshot | null,
    limit: number = 50
  ): Promise<{ prompts: Prompt[]; lastDoc: QueryDocumentSnapshot | null; hasMore: boolean }> {
    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const collectionRef = firestoreModule.collection(firestore, 'prompts');
    
    let queryRef = firestoreModule.query(
      collectionRef,
      firestoreModule.orderBy('createdAt', 'desc'),
      firestoreModule.limit(limit + 1) // Load one extra to check if there are more
    );

    // If we have a last document, start after it
    if (lastDoc) {
      queryRef = firestoreModule.query(
        collectionRef,
        firestoreModule.orderBy('createdAt', 'desc'),
        firestoreModule.startAfter(lastDoc),
        firestoreModule.limit(limit + 1)
      );
    }

    const snapshot = await firestoreModule.getDocs(queryRef);
    const docs = snapshot.docs;
    
    // Check if there are more documents
    const hasMore = docs.length > limit;
    const promptsToReturn = hasMore ? docs.slice(0, limit) : docs;
    
    const prompts = promptsToReturn
      .map((doc) => this.mapPrompt(doc, firestoreModule))
      .filter((prompt) => !prompt.isInvisible && !prompt.isPrivate);
    
    const newLastDoc = promptsToReturn.length > 0 ? promptsToReturn[promptsToReturn.length - 1] : null;

    return {
      prompts,
      lastDoc: newLastDoc as QueryDocumentSnapshot | null,
      hasMore
    };
  }

  /**
   * Get all prompts including invisible ones (for admin use)
   */
  allPrompts$(): Observable<Prompt[]> {
    return new Observable<Prompt[]>((subscriber) => {
      let unsubscribe: (() => void) | undefined;

      this.getFirestoreContext()
        .then(({ firestore, firestoreModule }) => {
          const collectionRef = firestoreModule.collection(firestore, 'prompts');
          const queryRef = firestoreModule.query(collectionRef, firestoreModule.orderBy('createdAt', 'desc'));

          unsubscribe = firestoreModule.onSnapshot(
            queryRef,
            (snapshot) => {
              const prompts = snapshot.docs.map((doc) => this.mapPrompt(doc, firestoreModule));
              subscriber.next(prompts);
            },
            (error) => subscriber.error(error)
          );
        })
        .catch((error) => subscriber.error(error));

      return () => unsubscribe?.();
    });
  }

  /**
   * Get all prompts including invisible and private ones (for collection use).
   * This allows collections to display prompts that are hidden from the home page.
   */
  promptsIncludingHidden$(): Observable<Prompt[]> {
    return new Observable<Prompt[]>((subscriber) => {
      let unsubscribe: (() => void) | undefined;

      this.getFirestoreContext()
        .then(({ firestore, firestoreModule }) => {
          const collectionRef = firestoreModule.collection(firestore, 'prompts');
          const queryRef = firestoreModule.query(collectionRef, firestoreModule.orderBy('createdAt', 'desc'));

          unsubscribe = firestoreModule.onSnapshot(
            queryRef,
            (snapshot) => {
              // Don't filter out invisible or private prompts - collections should show them
              const prompts = snapshot.docs.map((doc) => this.mapPrompt(doc, firestoreModule));
              subscriber.next(prompts);
            },
            (error) => subscriber.error(error)
          );
        })
        .catch((error) => subscriber.error(error));

      return () => unsubscribe?.();
    });
  }

  /**
   * Set isInvisible flag for multiple prompts (used to hide prompts from home screen)
   * @param promptIds Array of prompt IDs to update
   * @param isInvisible Whether to hide the prompts from home screen
   */
  async setPromptsInvisibility(promptIds: readonly string[], isInvisible: boolean): Promise<void> {
    if (!Array.isArray(promptIds) || promptIds.length === 0) {
      throw new Error('At least one prompt ID is required.');
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const batch = firestoreModule.writeBatch(firestore);

    for (const promptId of promptIds) {
      const trimmedId = promptId?.trim();
      if (!trimmedId) continue;

      const docRef = firestoreModule.doc(firestore, 'prompts', trimmedId);
      batch.update(docRef, { isInvisible, updatedAt: firestoreModule.serverTimestamp() });
    }

    await batch.commit();
  }

  /**
   * Get prompts by authorId (for profile page)
   * @param authorId The author's user ID
   * @param currentUserId Optional. If provided and matches authorId, private prompts will be included
   */
  promptsByAuthor$(authorId: string, currentUserId?: string): Observable<Prompt[]> {
    return new Observable<Prompt[]>((subscriber) => {
      let unsubscribe: (() => void) | undefined;

      const trimmedAuthorId = authorId?.trim();
      if (!trimmedAuthorId) {
        subscriber.next([]);
        return () => unsubscribe?.();
      }

      const isViewingOwnProfile = currentUserId && currentUserId === trimmedAuthorId;

      this.getFirestoreContext()
        .then(({ firestore, firestoreModule }) => {
          const collectionRef = firestoreModule.collection(firestore, 'prompts');
          const queryRef = firestoreModule.query(
            collectionRef,
            firestoreModule.where('authorId', '==', trimmedAuthorId),
            firestoreModule.orderBy('createdAt', 'desc')
          );

          unsubscribe = firestoreModule.onSnapshot(
            queryRef,
            (snapshot) => {
              const prompts = snapshot.docs
                .map((doc) => this.mapPrompt(doc, firestoreModule))
                .filter((prompt) => {
                  // Filter out invisible prompts unless viewing own profile
                  // (users should see their hidden prompts on their own profile)
                  if (prompt.isInvisible && !isViewingOwnProfile) return false;
                  // Filter out private prompts unless viewing own profile
                  if (prompt.isPrivate && !isViewingOwnProfile) return false;
                  // Filter out prompts that belong to an organization (they should only show on org page)
                  if (prompt.organizationId) return false;
                  return true;
                });
              subscriber.next(prompts);
            },
            (error) => subscriber.error(error)
          );
        })
        .catch((error) => subscriber.error(error));

      return () => unsubscribe?.();
    });
  }

  /**
   * Get prompts by authorId with pagination support (for infinite scroll on profile page)
   * Returns the first 50 prompts and the last document snapshot for pagination
   * @param authorId The author's user ID
   * @param currentUserId Optional. If provided and matches authorId, private prompts will be included
   */
  promptsByAuthorWithPagination$(
    authorId: string,
    currentUserId?: string
  ): Observable<{ prompts: Prompt[]; lastDoc: QueryDocumentSnapshot | null }> {
    return new Observable<{ prompts: Prompt[]; lastDoc: QueryDocumentSnapshot | null }>((subscriber) => {
      let unsubscribe: (() => void) | undefined;

      const trimmedAuthorId = authorId?.trim();
      if (!trimmedAuthorId) {
        subscriber.next({ prompts: [], lastDoc: null });
        return () => unsubscribe?.();
      }

      const isViewingOwnProfile = currentUserId && currentUserId === trimmedAuthorId;

      this.getFirestoreContext()
        .then(({ firestore, firestoreModule }) => {
          const collectionRef = firestoreModule.collection(firestore, 'prompts');
          const queryRef = firestoreModule.query(
            collectionRef,
            firestoreModule.where('authorId', '==', trimmedAuthorId),
            firestoreModule.orderBy('createdAt', 'desc'),
            firestoreModule.limit(50)
          );

          unsubscribe = firestoreModule.onSnapshot(
            queryRef,
            (snapshot) => {
              const prompts = snapshot.docs
                .map((doc) => this.mapPrompt(doc, firestoreModule))
                .filter((prompt) => {
                  if (prompt.isInvisible && !isViewingOwnProfile) return false;
                  if (prompt.isPrivate && !isViewingOwnProfile) return false;
                  if (prompt.organizationId) return false;
                  return true;
                });

              // Get the last document from the snapshot (before filtering) for pagination
              const lastDoc = snapshot.docs.length > 0 ? snapshot.docs[snapshot.docs.length - 1] : null;

              subscriber.next({ prompts, lastDoc: lastDoc as QueryDocumentSnapshot | null });
            },
            (error) => subscriber.error(error)
          );
        })
        .catch((error) => subscriber.error(error));

      return () => unsubscribe?.();
    });
  }

  /**
   * Load more prompts by author with pagination (for infinite scroll on profile page)
   * @param authorId The author's user ID
   * @param lastDoc The last document snapshot from the previous page
   * @param currentUserId Optional. If provided and matches authorId, private prompts will be included
   * @param limit Number of prompts to load (default: 50)
   * @returns Promise with the prompts and the last document snapshot for next page
   */
  async loadMorePromptsByAuthor(
    authorId: string,
    lastDoc?: QueryDocumentSnapshot | null,
    currentUserId?: string,
    limit: number = 50
  ): Promise<{ prompts: Prompt[]; lastDoc: QueryDocumentSnapshot | null; hasMore: boolean }> {
    const trimmedAuthorId = authorId?.trim();
    if (!trimmedAuthorId) {
      return { prompts: [], lastDoc: null, hasMore: false };
    }

    const isViewingOwnProfile = currentUserId && currentUserId === trimmedAuthorId;
    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const collectionRef = firestoreModule.collection(firestore, 'prompts');

    let queryRef = firestoreModule.query(
      collectionRef,
      firestoreModule.where('authorId', '==', trimmedAuthorId),
      firestoreModule.orderBy('createdAt', 'desc'),
      firestoreModule.limit(limit + 1) // Load one extra to check if there are more
    );

    // If we have a last document, start after it
    if (lastDoc) {
      queryRef = firestoreModule.query(
        collectionRef,
        firestoreModule.where('authorId', '==', trimmedAuthorId),
        firestoreModule.orderBy('createdAt', 'desc'),
        firestoreModule.startAfter(lastDoc),
        firestoreModule.limit(limit + 1)
      );
    }

    const snapshot = await firestoreModule.getDocs(queryRef);
    const docs = snapshot.docs;

    // Check if there are more documents
    const hasMore = docs.length > limit;
    const promptsToReturn = hasMore ? docs.slice(0, limit) : docs;

    const prompts = promptsToReturn
      .map((doc) => this.mapPrompt(doc, firestoreModule))
      .filter((prompt) => {
        if (prompt.isInvisible && !isViewingOwnProfile) return false;
        if (prompt.isPrivate && !isViewingOwnProfile) return false;
        if (prompt.organizationId) return false;
        return true;
      });

    const newLastDoc = promptsToReturn.length > 0 ? promptsToReturn[promptsToReturn.length - 1] : null;

    return {
      prompts,
      lastDoc: newLastDoc as QueryDocumentSnapshot | null,
      hasMore
    };
  }

  /**
   * Get prompts by organizationId (for organization page)
   * @param organizationId The organization's ID
   */
  promptsByOrganization$(organizationId: string): Observable<Prompt[]> {
    return new Observable<Prompt[]>((subscriber) => {
      let unsubscribe: (() => void) | undefined;

      const trimmedOrgId = organizationId?.trim();
      if (!trimmedOrgId) {
        subscriber.next([]);
        return () => unsubscribe?.();
      }

      this.getFirestoreContext()
        .then(({ firestore, firestoreModule }) => {
          const collectionRef = firestoreModule.collection(firestore, 'prompts');
          const queryRef = firestoreModule.query(
            collectionRef,
            firestoreModule.where('organizationId', '==', trimmedOrgId),
            firestoreModule.orderBy('createdAt', 'desc')
          );

          unsubscribe = firestoreModule.onSnapshot(
            queryRef,
            (snapshot) => {
              const prompts = snapshot.docs
                .map((doc) => this.mapPrompt(doc, firestoreModule))
                .filter((prompt) => {
                  // Filter out invisible prompts
                  if (prompt.isInvisible) return false;
                  // Filter out private prompts (organization prompts should be public)
                  if (prompt.isPrivate) return false;
                  return true;
                });
              subscriber.next(prompts);
            },
            (error) => subscriber.error(error)
          );
        })
        .catch((error) => subscriber.error(error));

      return () => unsubscribe?.();
    });
  }

  async createPrompt(input: CreatePromptInput): Promise<string> {
    const title = input.title?.trim();
    const content = input.content?.trim();
    const imageUrl = input.imageUrl?.trim();
    const tag = input.tag?.trim();
    const authorId = input.authorId?.trim();

    if (!title) {
      throw new Error('A title is required to create a prompt.');
    }

    // Either content or imageUrl must be provided
    if (!content && !imageUrl) {
      throw new Error('Either content or an image is required to create a prompt.');
    }

    if (!tag) {
      throw new Error('A tag is required to create a prompt.');
    }

    if (!authorId) {
      throw new Error('An author ID is required to create a prompt.');
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();

    const customUrl = input.customUrl?.trim() || undefined;
    const normalizedTag = tag.toLowerCase();
    const views = typeof input.views === 'number' && input.views >= 0 ? input.views : 0;
    const likes = typeof input.likes === 'number' && input.likes >= 0 ? input.likes : 0;
    const launchGpt = typeof input.launchGpt === 'number' && input.launchGpt >= 0 ? input.launchGpt : 0;
    const launchGemini = typeof input.launchGemini === 'number' && input.launchGemini >= 0 ? input.launchGemini : 0;
    const launchClaude = typeof input.launchClaude === 'number' && input.launchClaude >= 0 ? input.launchClaude : 0;
    const launchGrok = typeof input.launchGrok === 'number' && input.launchGrok >= 0 ? input.launchGrok : 0;
    const copied = typeof input.copied === 'number' && input.copied >= 0 ? input.copied : 0;
    const totalLaunch = launchGpt + launchGemini + launchClaude + launchGrok + copied;
    const timestamp = firestoreModule.serverTimestamp();

    const payload: Record<string, unknown> = {
      authorId,
      title,
      content: content || '',
      tag: normalizedTag,
      views,
      likes,
      launchGpt,
      launchGemini,
      launchClaude,
      copied,
      totalLaunch,
      createdAt: timestamp,
      updatedAt: timestamp
    };

    if (imageUrl) {
      payload['imageUrl'] = imageUrl;
    }

    if (customUrl) {
      payload['customUrl'] = customUrl;
    }

    // Add isPrivate if provided
    if (typeof input.isPrivate === 'boolean') {
      payload['isPrivate'] = input.isPrivate;
    }

    // Add organizationId if provided
    if (input.organizationId) {
      payload['organizationId'] = input.organizationId;
    }

    // Track bulk upload initial values if this is a bulk upload
    if (input.isBulkUpload) {
      payload['isBulkUpload'] = true;
      // Store initial values to calculate real launches later
      if (launchGpt > 0) payload['initialLaunchGpt'] = launchGpt;
      if (launchGemini > 0) payload['initialLaunchGemini'] = launchGemini;
      if (launchClaude > 0) payload['initialLaunchClaude'] = launchClaude;
      if (launchGrok > 0) payload['initialLaunchGrok'] = launchGrok;
      if (copied > 0) payload['initialCopied'] = copied;
      if (likes > 0) payload['initialLikes'] = likes;
    }

    // Add fork-related fields if this is a fork
    if (input.forkedFromPromptId) {
      payload['forkedFromPromptId'] = input.forkedFromPromptId;
      if (input.forkedFromAuthorId) {
        payload['forkedFromAuthorId'] = input.forkedFromAuthorId;
      }
      if (input.forkedFromTitle) {
        payload['forkedFromTitle'] = input.forkedFromTitle;
      }
      if (input.forkedFromCustomUrl) {
        payload['forkedFromCustomUrl'] = input.forkedFromCustomUrl;
      }

      // Increment forkCount on the original prompt
      const originalPromptRef = firestoreModule.doc(firestore, 'prompts', input.forkedFromPromptId);
      await firestoreModule.runTransaction(firestore, async (tx) => {
        const originalSnap = await tx.get(originalPromptRef as any);
        if (originalSnap.exists()) {
          const originalData = originalSnap.data() as Record<string, unknown>;
          const currentForkCount = typeof originalData['forkCount'] === 'number' ? originalData['forkCount'] : 0;
          const newForkCount = currentForkCount + 1;
          tx.update(originalPromptRef as any, { 
            forkCount: firestoreModule.increment ? firestoreModule.increment(1) : newForkCount 
          });
        }
      });
    }

    const docRef = await firestoreModule.addDoc(firestoreModule.collection(firestore, 'prompts'), payload);

    this.recordWeeklyAction(docRef.id, 'created');
    return docRef.id;
  }

  async updatePrompt(id: string, input: UpdatePromptInput, authorId: string): Promise<void> {
    const trimmedId = id?.trim();
    const trimmedAuthorId = authorId?.trim();

    if (!trimmedId) {
      throw new Error('A prompt id is required to update a prompt.');
    }

    if (!trimmedAuthorId) {
      throw new Error('An author ID is required to update a prompt.');
    }

    const title = input.title?.trim();
    const content = input.content?.trim();
    // Check if imageUrl is explicitly set to empty string (indicates deletion) or has a value
    const imageUrlToDelete = input.imageUrl === '';
    const imageUrl = input.imageUrl && input.imageUrl !== '' ? input.imageUrl.trim() : undefined;
    const tag = input.tag?.trim();

    if (!title) {
      throw new Error('A title is required to update a prompt.');
    }

    if (!tag) {
      throw new Error('A tag is required to update a prompt.');
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();
    
    // Fetch the existing prompt to check ownership and authorId
    const docRef = firestoreModule.doc(firestore, 'prompts', trimmedId);
    const docSnap = await firestoreModule.getDoc(docRef);

    if (!docSnap.exists()) {
      throw new Error('Prompt not found.');
    }

    const existingData = docSnap.data() as Record<string, unknown>;
    const existingAuthorId = typeof existingData['authorId'] === 'string' ? existingData['authorId'] : '';
    const existingImageUrl = typeof existingData['imageUrl'] === 'string' ? existingData['imageUrl'] : undefined;

    // Either content or imageUrl (from input or existing) must be provided
    // Don't count empty string as a valid imageUrl for validation
    const finalImageUrl = imageUrl || (imageUrlToDelete ? undefined : existingImageUrl);
    if (!content && !finalImageUrl) {
      throw new Error('Either content or an image is required to update a prompt.');
    }

    // Check if user is the author
    if (existingAuthorId && existingAuthorId !== trimmedAuthorId) {
      throw new Error('You do not have permission to edit this prompt. Only the author can edit it.');
    }

    const normalizedTag = tag.toLowerCase();
    const customUrlRaw = input.customUrl ?? '';
    const customUrl = customUrlRaw.trim();

    const updatePayload: Record<string, unknown> = {
      title,
      content: content || '',
      tag: normalizedTag,
      updatedAt: firestoreModule.serverTimestamp()
    };

    // If authorId wasn't set before, add it now
    if (!existingAuthorId) {
      updatePayload['authorId'] = trimmedAuthorId;
    }

    // Handle imageUrl: if explicitly set to empty string, delete it; if provided, use it; otherwise preserve existing
    if (imageUrlToDelete) {
      // Explicitly set to empty string - user wants to delete the image
      updatePayload['imageUrl'] = firestoreModule.deleteField();
    } else if (imageUrl) {
      // New image provided, use it
      updatePayload['imageUrl'] = imageUrl;
    } else if (existingImageUrl) {
      // No new image provided, but existing image exists - preserve it
      updatePayload['imageUrl'] = existingImageUrl;
    } else {
      // No image provided and no existing image - ensure it's deleted
      updatePayload['imageUrl'] = firestoreModule.deleteField();
    }

    if (customUrl) {
      updatePayload['customUrl'] = customUrl;
    } else {
      updatePayload['customUrl'] = firestoreModule.deleteField();
    }

    // Add isPrivate if provided
    if (typeof input.isPrivate === 'boolean') {
      updatePayload['isPrivate'] = input.isPrivate;
    }

    await firestoreModule.updateDoc(docRef, updatePayload);
  }

  async uploadPromptImage(promptId: string, file: File, userId: string): Promise<string> {
    const trimmedId = promptId?.trim();

    if (!trimmedId) {
      throw new Error('A prompt id is required to upload an image.');
    }

    if (!file) {
      throw new Error('A file is required to upload.');
    }

    // Validate file type
    if (!file.type.startsWith('image/')) {
      throw new Error('Only image files are allowed.');
    }

    // Validate file size (max 10MB)
    const maxSize = 10 * 1024 * 1024; // 10MB
    if (file.size > maxSize) {
      throw new Error('Image size must be less than 10MB.');
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const docRef = firestoreModule.doc(firestore, 'prompts', trimmedId);
    const docSnap = await firestoreModule.getDoc(docRef);

    if (!docSnap.exists()) {
      throw new Error('Prompt not found.');
    }

    const existingData = docSnap.data() as Record<string, unknown>;
    const existingAuthorId = typeof existingData['authorId'] === 'string' ? existingData['authorId'] : '';

    // Check if user is the author
    if (existingAuthorId && existingAuthorId !== userId) {
      throw new Error('You can only upload images for prompts you created.');
    }

    // Import Firebase Storage
    const storageModule = await import('firebase/storage');
    const storage = storageModule.getStorage(this.app);

    // Delete old image if it exists
    const existingImageUrl = typeof existingData['imageUrl'] === 'string' ? existingData['imageUrl'] : undefined;
    if (existingImageUrl) {
      try {
        const oldImageRef = storageModule.ref(storage, existingImageUrl);
        await storageModule.deleteObject(oldImageRef);
      } catch (error) {
        // Ignore errors when deleting old image (might not exist)
        console.warn('Failed to delete old image', error);
      }
    }

    // Create a unique filename
    const fileExtension = file.name.split('.').pop() || 'jpg';
    const fileName = `prompts/${trimmedId}/image-${Date.now()}.${fileExtension}`;
    const storageRef = storageModule.ref(storage, fileName);

    // Upload the file
    await storageModule.uploadBytes(storageRef, file);

    // Get the download URL
    const downloadURL = await storageModule.getDownloadURL(storageRef);

    // Update the prompt with the new image URL
    await firestoreModule.updateDoc(docRef, {
      imageUrl: downloadURL,
      updatedAt: firestoreModule.serverTimestamp()
    });

    return downloadURL;
  }

  private mapPrompt(
    doc: QueryDocumentSnapshot,
    _firestoreModule: typeof import('firebase/firestore')
  ): Prompt {
    const data = doc.data() as Record<string, unknown>;

    return this.cachePromptForNavigation(this.mapPromptData(doc.id, data));
  }

  private mapPromptData(id: string, data: Record<string, unknown>): Prompt {
    const authorIdValue = data['authorId'];
    const titleValue = data['title'];
    const contentValue = data['content'];
    const imageUrlValue = data['imageUrl'];
    const tagValue = data['tag'];
    const customUrlValue = data['customUrl'];
    const viewsValue = data['views'];
    const likesValue = data['likes'];
    const launchGptValue = data['launchGpt'];
    const launchGeminiValue = data['launchGemini'];
    const launchClaudeValue = data['launchClaude'];
    const launchGrokValue = data['launchGrok'];
    const launchRocketValue = data['launchRocket'];
    const copiedValue = data['copied'];
    const totalLaunchValue = data['totalLaunch'];
    const isInvisibleValue = data['isInvisible'];
    const isPrivateValue = data['isPrivate'];
    const createdAtValue = data['createdAt'];
    const updatedAtValue = data['updatedAt'];
    const forkedFromPromptIdValue = data['forkedFromPromptId'];
    const forkedFromAuthorIdValue = data['forkedFromAuthorId'];
    const forkedFromTitleValue = data['forkedFromTitle'];
    const forkedFromCustomUrlValue = data['forkedFromCustomUrl'];
    const forkCountValue = data['forkCount'];
    const organizationIdValue = data['organizationId'];
    // Bulk upload tracking fields
    const isBulkUploadValue = data['isBulkUpload'];
    const initialLaunchGptValue = data['initialLaunchGpt'];
    const initialLaunchGeminiValue = data['initialLaunchGemini'];
    const initialLaunchClaudeValue = data['initialLaunchClaude'];
    const initialLaunchGrokValue = data['initialLaunchGrok'];
    const initialLaunchRocketValue = data['initialLaunchRocket'];
    const initialCopiedValue = data['initialCopied'];
    const initialLikesValue = data['initialLikes'];

    const launchGpt = typeof launchGptValue === 'number' ? launchGptValue : 0;
    const launchGemini = typeof launchGeminiValue === 'number' ? launchGeminiValue : 0;
    const launchClaude = typeof launchClaudeValue === 'number' ? launchClaudeValue : 0;
    const launchGrok = typeof launchGrokValue === 'number' ? launchGrokValue : 0;
    const launchRocket = typeof launchRocketValue === 'number' ? launchRocketValue : 0;
    const copied = typeof copiedValue === 'number' ? copiedValue : 0;
    // Calculate totalLaunch if not present, otherwise use stored value
    const totalLaunch = typeof totalLaunchValue === 'number' 
      ? totalLaunchValue 
      : launchGpt + launchGemini + launchClaude + launchGrok + launchRocket + copied;

    return {
      id,
      authorId: typeof authorIdValue === 'string' ? authorIdValue : '',
      title: typeof titleValue === 'string' ? titleValue : '',
      content: typeof contentValue === 'string' ? contentValue : '',
      imageUrl: typeof imageUrlValue === 'string' ? imageUrlValue : undefined,
      tag: typeof tagValue === 'string' ? tagValue : 'general',
      customUrl: typeof customUrlValue === 'string' ? customUrlValue : undefined,
      views: typeof viewsValue === 'number' ? viewsValue : 0,
      likes: typeof likesValue === 'number' ? likesValue : 0,
      launchGpt,
      launchGemini,
      launchClaude,
      launchGrok,
      launchRocket,
      copied,
      totalLaunch,
      isInvisible: typeof isInvisibleValue === 'boolean' ? isInvisibleValue : false,
      isPrivate: typeof isPrivateValue === 'boolean' ? isPrivateValue : false,
      createdAt: this.toDate(createdAtValue),
      updatedAt: this.toDate(updatedAtValue),
      forkedFromPromptId: typeof forkedFromPromptIdValue === 'string' ? forkedFromPromptIdValue : undefined,
      forkedFromAuthorId: typeof forkedFromAuthorIdValue === 'string' ? forkedFromAuthorIdValue : undefined,
      forkedFromTitle: typeof forkedFromTitleValue === 'string' ? forkedFromTitleValue : undefined,
      forkedFromCustomUrl: typeof forkedFromCustomUrlValue === 'string' ? forkedFromCustomUrlValue : undefined,
      forkCount: typeof forkCountValue === 'number' ? forkCountValue : undefined,
      organizationId: typeof organizationIdValue === 'string' ? organizationIdValue : undefined,
      // Bulk upload tracking fields
      isBulkUpload: typeof isBulkUploadValue === 'boolean' ? isBulkUploadValue : undefined,
      initialLaunchGpt: typeof initialLaunchGptValue === 'number' ? initialLaunchGptValue : undefined,
      initialLaunchGemini: typeof initialLaunchGeminiValue === 'number' ? initialLaunchGeminiValue : undefined,
      initialLaunchClaude: typeof initialLaunchClaudeValue === 'number' ? initialLaunchClaudeValue : undefined,
      initialLaunchGrok: typeof initialLaunchGrokValue === 'number' ? initialLaunchGrokValue : undefined,
      initialLaunchRocket: typeof initialLaunchRocketValue === 'number' ? initialLaunchRocketValue : undefined,
      initialCopied: typeof initialCopiedValue === 'number' ? initialCopiedValue : undefined,
      initialLikes: typeof initialLikesValue === 'number' ? initialLikesValue : undefined
    };
  }

  async deletePrompt(id: string, authorId: string): Promise<void> {
    const trimmedId = id?.trim();
    const trimmedAuthorId = authorId?.trim();

    if (!trimmedId) {
      throw new Error('A prompt id is required to delete a prompt.');
    }

    if (!trimmedAuthorId) {
      throw new Error('An author ID is required to delete a prompt.');
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const docRef = firestoreModule.doc(firestore, 'prompts', trimmedId);
    
    // Fetch the existing prompt to check ownership
    const docSnap = await firestoreModule.getDoc(docRef);

    if (!docSnap.exists()) {
      throw new Error('Prompt not found.');
    }

    const existingData = docSnap.data() as Record<string, unknown>;
    const existingAuthorId = typeof existingData['authorId'] === 'string' ? existingData['authorId'] : '';

    // Check if user is the author
    if (existingAuthorId && existingAuthorId !== trimmedAuthorId) {
      throw new Error('You do not have permission to delete this prompt. Only the author can delete it.');
    }

    await firestoreModule.deleteDoc(docRef);
  }

  private toDate(value: unknown): Date | undefined {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? undefined : value;
    }

    if (typeof value === 'string') {
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? undefined : parsed;
    }

    if (value && typeof value === 'object' && 'toDate' in (value as { toDate?: () => Date })) {
      const possibleDate = (value as { toDate?: () => Date }).toDate;
      return typeof possibleDate === 'function' ? possibleDate.call(value) : undefined;
    }

    return undefined;
  }

  private async getFirestoreContext() {
    const firestoreModule = await this.importFirestoreModule();

    if (!this.firestore) {
      this.firestore = firestoreModule.getFirestore(this.app);
    }

    return {
      firestore: this.firestore,
      firestoreModule
    };
  }

  private async importFirestoreModule() {
    if (!this.firestoreModule) {
      this.firestoreModule = await import('firebase/firestore');
    }

    return this.firestoreModule;
  }

  /**
   * Check whether an actor (user or client) has liked a prompt.
   * actorId should be a stable string identifying the actor (for users use `u_<uid>`, for clients `c_<clientId>`).
   */
  async hasLiked(promptId: string, actorId: string): Promise<boolean> {
    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const likeDocId = `${promptId}_${actorId}`;
    const likeDocRef = firestoreModule.doc(firestore, 'promptLikes', likeDocId);
    const snap = await firestoreModule.getDoc(likeDocRef);
    return snap.exists();
  }

  async fetchLikedPrompts(actorId: string): Promise<Prompt[]> {
    const trimmedActorId = actorId?.trim();

    if (!trimmedActorId) {
      return [];
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();

    const likesQuery = firestoreModule.query(
      firestoreModule.collection(firestore, 'promptLikes'),
      firestoreModule.where('actorId', '==', trimmedActorId),
      firestoreModule.orderBy('createdAt', 'desc'),
      firestoreModule.limit(200)
    );

    const likeSnapshot = await firestoreModule.getDocs(likesQuery);

    if (likeSnapshot.empty) {
      return [];
    }

    const likedEntries = likeSnapshot.docs
      .map((doc, index) => {
        const data = doc.data() as Record<string, unknown> | undefined;
        const promptId = typeof data?.['promptId'] === 'string' ? data?.['promptId'].trim() : undefined;

        if (!promptId) {
          return null;
        }

        return { promptId, order: index };
      })
      .filter((entry): entry is { promptId: string; order: number } => !!entry);

    if (!likedEntries.length) {
      return [];
    }

    const orderMap = new Map<string, number>();
    const promptIds: string[] = [];

    likedEntries.forEach(entry => {
      if (!orderMap.has(entry.promptId)) {
        orderMap.set(entry.promptId, entry.order);
        promptIds.push(entry.promptId);
      }
    });

    const prompts: Prompt[] = [];
    const chunkSize = 10;

    for (let i = 0; i < promptIds.length; i += chunkSize) {
      const chunk = promptIds.slice(i, i + chunkSize);

      const promptQuery = firestoreModule.query(
        firestoreModule.collection(firestore, 'prompts'),
        firestoreModule.where(firestoreModule.documentId(), 'in', chunk)
      );

      const promptSnapshot = await firestoreModule.getDocs(promptQuery);

      promptSnapshot.docs.forEach(doc => {
        const prompt = this.mapPrompt(doc as QueryDocumentSnapshot, firestoreModule);
        // Filter out invisible and private prompts
        if (!prompt.isInvisible && !prompt.isPrivate) {
          prompts.push(prompt);
        }
      });
    }

    prompts.sort((a, b) => {
      const aOrder = orderMap.get(a.id ?? '') ?? Number.MAX_SAFE_INTEGER;
      const bOrder = orderMap.get(b.id ?? '') ?? Number.MAX_SAFE_INTEGER;
      return aOrder - bOrder;
    });

    return prompts;
  }

  /**
   * Track a launch for a prompt. Increments the appropriate counter and totalLaunch.
   * @param promptId The prompt ID
   * @param launchType The type of launch: 'gpt', 'gemini', 'claude', 'grok', 'rocket', or 'copied'
   * @returns The updated launch counts
   */
  async trackLaunch(promptId: string, launchType: 'gpt' | 'gemini' | 'claude' | 'grok' | 'rocket' | 'copied'): Promise<{
    launchGpt: number;
    launchGemini: number;
    launchClaude: number;
    launchGrok: number;
    launchRocket: number;
    copied: number;
    totalLaunch: number;
  }> {
    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const promptDocRef = firestoreModule.doc(firestore, 'prompts', promptId);

    const result = await firestoreModule.runTransaction(firestore, async (tx) => {
      const promptSnap = await tx.get(promptDocRef as any);

      if (!promptSnap.exists()) {
        throw new Error('Prompt not found');
      }

      const promptData = promptSnap.data() as Record<string, unknown> | undefined;
      const launchGpt = typeof promptData?.['launchGpt'] === 'number' ? promptData['launchGpt'] : 0;
      const launchGemini = typeof promptData?.['launchGemini'] === 'number' ? promptData['launchGemini'] : 0;
      const launchClaude = typeof promptData?.['launchClaude'] === 'number' ? promptData['launchClaude'] : 0;
      const launchGrok = typeof promptData?.['launchGrok'] === 'number' ? promptData['launchGrok'] : 0;
      const launchRocket = typeof promptData?.['launchRocket'] === 'number' ? promptData['launchRocket'] : 0;
      const copied = typeof promptData?.['copied'] === 'number' ? promptData['copied'] : 0;

      let newLaunchGpt = launchGpt;
      let newLaunchGemini = launchGemini;
      let newLaunchClaude = launchClaude;
      let newLaunchGrok = launchGrok;
      let newLaunchRocket = launchRocket;
      let newCopied = copied;

      switch (launchType) {
        case 'gpt':
          newLaunchGpt = launchGpt + 1;
          break;
        case 'gemini':
          newLaunchGemini = launchGemini + 1;
          break;
        case 'claude':
          newLaunchClaude = launchClaude + 1;
          break;
        case 'grok':
          newLaunchGrok = launchGrok + 1;
          break;
        case 'rocket':
          newLaunchRocket = launchRocket + 1;
          break;
        case 'copied':
          newCopied = copied + 1;
          break;
      }

      const newTotalLaunch = newLaunchGpt + newLaunchGemini + newLaunchClaude + newLaunchGrok + newLaunchRocket + newCopied;

      const updateData = {
        launchGpt: newLaunchGpt,
        launchGemini: newLaunchGemini,
        launchClaude: newLaunchClaude,
        launchGrok: newLaunchGrok,
        launchRocket: newLaunchRocket,
        copied: newCopied,
        totalLaunch: newTotalLaunch
      };

      tx.update(promptDocRef as any, updateData as any);

      return {
        launchGpt: newLaunchGpt,
        launchGemini: newLaunchGemini,
        launchClaude: newLaunchClaude,
        launchGrok: newLaunchGrok,
        launchRocket: newLaunchRocket,
        copied: newCopied,
        totalLaunch: newTotalLaunch
      };
    });

    this.recordWeeklyAction(promptId, launchType === 'copied' ? 'copy' : 'launch');
    return result as {
      launchGpt: number;
      launchGemini: number;
      launchClaude: number;
      launchGrok: number;
      launchRocket: number;
      copied: number;
      totalLaunch: number;
    };
  }

  /**
   * Toggle a like for an actor on a prompt. Uses a transaction to ensure likes count stays consistent.
   * Returns the new liked state and the resulting likes count.
   */
  async toggleLike(promptId: string, actorId: string): Promise<{ liked: boolean; likes: number }> {
    const { firestore, firestoreModule } = await this.getFirestoreContext();

    const likeDocId = `${promptId}_${actorId}`;
    const likeDocRef = firestoreModule.doc(firestore, 'promptLikes', likeDocId);
    const promptDocRef = firestoreModule.doc(firestore, 'prompts', promptId);

    const result = await firestoreModule.runTransaction(firestore, async (tx) => {
      const likeSnap = await tx.get(likeDocRef as any);
      const promptSnap = await tx.get(promptDocRef as any);

      if (!promptSnap.exists()) {
        throw new Error('Prompt not found');
      }

  const promptData = promptSnap.data() as Record<string, unknown> | undefined;
  const likesVal = promptData ? promptData['likes'] : undefined;
  const currentLikes = typeof likesVal === 'number' ? likesVal : 0;

      if (likeSnap.exists()) {
        // remove like
        tx.delete(likeDocRef as any);
        const newLikes = Math.max(0, currentLikes - 1);
        tx.update(promptDocRef as any, { likes: firestoreModule.increment ? firestoreModule.increment(-1) : newLikes });
        return { liked: false, likes: newLikes };
      } else {
        // add like
        tx.set(likeDocRef as any, { promptId, actorId, createdAt: firestoreModule.serverTimestamp() });
        tx.update(promptDocRef as any, { likes: firestoreModule.increment ? firestoreModule.increment(1) : currentLikes + 1 });
        return { liked: true, likes: currentLikes + 1 };
      }
    });

    return result as { liked: boolean; likes: number };
  }

  /**
   * Get a prompt by its custom URL. This is efficient and works for public access.
   * @param customUrl The custom URL to look up
   * @returns The prompt if found, undefined otherwise
   */
  async getPromptByCustomUrl(customUrl: string): Promise<Prompt | undefined> {
    const trimmed = customUrl?.trim();
    if (!trimmed) {
      return undefined;
    }

    const cached = this.takeCachedPromptForNavigation(trimmed);
    if (cached) {
      return cached;
    }

    try {
      return await this.getPromptByCustomUrlFromRest(trimmed);
    } catch (error) {
      // Preserve the SDK query as a resilience fallback. The REST path lets public
      // prompt pages render without first downloading the full Firestore SDK.
      console.warn('Fast prompt lookup failed; falling back to Firestore SDK.', error);
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();

    // Query for prompt with this custom URL
    const queryRef = firestoreModule.query(
      firestoreModule.collection(firestore, 'prompts'),
      firestoreModule.where('customUrl', '==', trimmed),
      firestoreModule.limit(1)
    );

    const snapshot = await firestoreModule.getDocs(queryRef);

    if (snapshot.empty) {
      return undefined;
    }

    const doc = snapshot.docs[0];
    const prompt = this.mapPrompt(doc, firestoreModule);
    // Filter out invisible prompts
    if (prompt.isInvisible) {
      return undefined;
    }
    return prompt;
  }

  private async getPromptByCustomUrlFromRest(customUrl: string): Promise<Prompt | undefined> {
    const projectId = environment.firebase.projectId;
    const apiKey = environment.firebase.apiKey;
    const endpoint =
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
      `/databases/(default)/documents:runQuery?key=${encodeURIComponent(apiKey)}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'prompts' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'customUrl' },
                op: 'EQUAL',
                value: { stringValue: customUrl }
              }
            },
            limit: 1
          }
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Prompt query returned HTTP ${response.status}.`);
      }

      const results = await response.json() as Array<{ document?: FirestoreRestDocument }>;
      const document = Array.isArray(results)
        ? results.find(result => result.document)?.document
        : undefined;

      if (!document) {
        return undefined;
      }

      const prompt = this.mapRestPrompt(document);
      return prompt.isInvisible ? undefined : prompt;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private mapRestPrompt(document: FirestoreRestDocument): Prompt {
    const data = Object.fromEntries(
      Object.entries(document.fields ?? {}).map(([key, value]) => [
        key,
        this.decodeFirestoreRestValue(value)
      ])
    );
    const id = decodeURIComponent(document.name.split('/').pop() ?? '');

    return this.cachePromptForNavigation(this.mapPromptData(id, data));
  }

  private cachePromptForNavigation(prompt: Prompt): Prompt {
    if (prompt.isInvisible) {
      return prompt;
    }

    this.promptNavigationCache.set(prompt.id, prompt);
    this.promptNavigationCache.set(prompt.id.slice(0, 8), prompt);
    if (prompt.customUrl) {
      this.promptNavigationCache.set(prompt.customUrl, prompt);
    }
    return prompt;
  }

  private takeCachedPromptForNavigation(identifier: string): Prompt | undefined {
    const prompt = this.promptNavigationCache.get(identifier);
    if (!prompt) {
      return undefined;
    }

    this.promptNavigationCache.delete(prompt.id);
    this.promptNavigationCache.delete(prompt.id.slice(0, 8));
    if (prompt.customUrl) {
      this.promptNavigationCache.delete(prompt.customUrl);
    }
    return prompt;
  }

  private decodeFirestoreRestValue(value: FirestoreRestValue): unknown {
    if (typeof value.stringValue === 'string') return value.stringValue;
    if (typeof value.integerValue === 'string') return Number(value.integerValue);
    if (typeof value.doubleValue === 'number') return value.doubleValue;
    if (typeof value.booleanValue === 'boolean') return value.booleanValue;
    if (typeof value.timestampValue === 'string') return new Date(value.timestampValue);
    if ('nullValue' in value) return null;
    if (value.arrayValue) {
      return (value.arrayValue.values ?? []).map(item => this.decodeFirestoreRestValue(item));
    }
    if (value.mapValue) {
      return Object.fromEntries(
        Object.entries(value.mapValue.fields ?? {}).map(([key, item]) => [
          key,
          this.decodeFirestoreRestValue(item)
        ])
      );
    }
    return undefined;
  }

  /**
   * Get a prompt by its ID. Supports full ID or short prefix match.
   * @param id The prompt ID or short prefix
   * @returns The prompt if found, undefined otherwise
   */
  async getPromptById(id: string): Promise<Prompt | undefined> {
    const trimmed = id?.trim();
    if (!trimmed) {
      return undefined;
    }

    const cached = this.takeCachedPromptForNavigation(trimmed);
    if (cached) {
      return cached;
    }

    try {
      return trimmed.length < 20
        ? await this.getPromptByIdPrefixFromRest(trimmed)
        : await this.getPromptByIdFromRest(trimmed);
    } catch (error) {
      console.warn('Fast prompt ID lookup failed; falling back to Firestore SDK.', error);
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();

    // First try exact match
    try {
      const docRef = firestoreModule.doc(firestore, 'prompts', trimmed);
      const docSnap = await firestoreModule.getDoc(docRef);
      
      if (docSnap.exists()) {
        const prompt = this.mapPrompt(docSnap as QueryDocumentSnapshot, firestoreModule);
        // Filter out invisible prompts
        if (prompt.isInvisible) {
          return undefined;
        }
        return prompt;
      }
    } catch (error) {
      // If exact match fails, try prefix match
    }

    // If exact match not found, try prefix match by querying all prompts
    // This is less efficient but necessary for short ID prefixes
    // In production, you might want to store a shortId field for better performance
    const collectionRef = firestoreModule.collection(firestore, 'prompts');
    const snapshot = await firestoreModule.getDocs(collectionRef);
    
    const found = snapshot.docs
      .map(doc => this.mapPrompt(doc, firestoreModule))
      .find(p => (p.id === trimmed || p.id.startsWith(trimmed)) && !p.isInvisible);

    return found;
  }

  private async getPromptByIdFromRest(id: string): Promise<Prompt | undefined> {
    const projectId = environment.firebase.projectId;
    const apiKey = environment.firebase.apiKey;
    const endpoint =
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
      `/databases/(default)/documents/prompts/${encodeURIComponent(id)}` +
      `?key=${encodeURIComponent(apiKey)}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);

    try {
      const response = await fetch(endpoint, { signal: controller.signal });

      if (response.status === 404) {
        return undefined;
      }
      if (!response.ok) {
        throw new Error(`Prompt lookup returned HTTP ${response.status}.`);
      }

      const document = await response.json() as FirestoreRestDocument;
      const prompt = this.mapRestPrompt(document);
      return prompt.isInvisible ? undefined : prompt;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async getPromptByIdPrefixFromRest(idPrefix: string): Promise<Prompt | undefined> {
    const projectId = environment.firebase.projectId;
    const apiKey = environment.firebase.apiKey;
    const endpoint =
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
      `/databases/(default)/documents:runQuery?key=${encodeURIComponent(apiKey)}`;
    const documentPrefix =
      `projects/${projectId}/databases/(default)/documents/prompts/${idPrefix}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'prompts' }],
            where: {
              compositeFilter: {
                op: 'AND',
                filters: [
                  {
                    fieldFilter: {
                      field: { fieldPath: '__name__' },
                      op: 'GREATER_THAN_OR_EQUAL',
                      value: { referenceValue: documentPrefix }
                    }
                  },
                  {
                    fieldFilter: {
                      field: { fieldPath: '__name__' },
                      op: 'LESS_THAN',
                      value: { referenceValue: `${documentPrefix}\uf8ff` }
                    }
                  }
                ]
              }
            },
            orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
            limit: 1
          }
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Prompt prefix query returned HTTP ${response.status}.`);
      }

      const results = await response.json() as Array<{ document?: FirestoreRestDocument }>;
      const document = Array.isArray(results)
        ? results.find(result => result.document)?.document
        : undefined;

      if (!document) {
        return undefined;
      }

      const prompt = this.mapRestPrompt(document);
      return prompt.isInvisible ? undefined : prompt;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Check if a custom URL is already taken by another prompt.
   * This uses a Firestore query which should be fast with a proper index on customUrl.
   * @param customUrl The custom URL to check (should already be trimmed and normalized)
   * @param excludePromptId Optional prompt ID to exclude from the check (useful when editing)
   * @returns true if the custom URL is taken, false otherwise
   */
  async isCustomUrlTaken(customUrl: string, excludePromptId?: string | null): Promise<boolean> {
    const trimmed = customUrl?.trim();
    if (!trimmed) {
      return false;
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();

    // Query for prompts with this custom URL
    const queryRef = firestoreModule.query(
      firestoreModule.collection(firestore, 'prompts'),
      firestoreModule.where('customUrl', '==', trimmed),
      firestoreModule.limit(1)
    );

    const snapshot = await firestoreModule.getDocs(queryRef);

    if (snapshot.empty) {
      return false;
    }

    // If we're editing a prompt, check if the found prompt is the one being edited
    if (excludePromptId) {
      const foundDoc = snapshot.docs[0];
      return foundDoc.id !== excludePromptId;
    }

    return true;
  }

  /**
   * Bulk assign authorId to multiple prompts (admin only)
   */
  async bulkAssignAuthor(promptIds: string[], authorId: string): Promise<void> {
    const trimmedAuthorId = authorId?.trim();
    if (!trimmedAuthorId) {
      throw new Error('An author ID is required.');
    }

    if (!Array.isArray(promptIds) || promptIds.length === 0) {
      throw new Error('At least one prompt ID is required.');
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const batch = firestoreModule.writeBatch(firestore);

    for (const promptId of promptIds) {
      const trimmedId = promptId?.trim();
      if (!trimmedId) continue;

      const docRef = firestoreModule.doc(firestore, 'prompts', trimmedId);
      batch.update(docRef, { authorId: trimmedAuthorId });
    }

    await batch.commit();
  }

  /**
   * Bulk delete multiple prompts (admin only)
   */
  async bulkDeletePrompts(promptIds: string[]): Promise<void> {
    if (!Array.isArray(promptIds) || promptIds.length === 0) {
      throw new Error('At least one prompt ID is required.');
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const batch = firestoreModule.writeBatch(firestore);

    for (const promptId of promptIds) {
      const trimmedId = promptId?.trim();
      if (!trimmedId) continue;

      const docRef = firestoreModule.doc(firestore, 'prompts', trimmedId);
      batch.delete(docRef);
    }

    await batch.commit();
  }

  /**
   * Bulk toggle visibility of multiple prompts (admin only)
   */
  async bulkToggleVisibility(promptIds: string[], isInvisible: boolean): Promise<void> {
    if (!Array.isArray(promptIds) || promptIds.length === 0) {
      throw new Error('At least one prompt ID is required.');
    }

    const { firestore, firestoreModule } = await this.getFirestoreContext();
    const batch = firestoreModule.writeBatch(firestore);

    for (const promptId of promptIds) {
      const trimmedId = promptId?.trim();
      if (!trimmedId) continue;

      const docRef = firestoreModule.doc(firestore, 'prompts', trimmedId);
      batch.update(docRef, { isInvisible });
    }

    await batch.commit();
  }

  private recordWeeklyAction(promptId: string, action: 'launch' | 'copy' | 'created'): void {
    if (typeof window === 'undefined') return;
    const editionId = new URLSearchParams(window.location.search).get('edition');
    if (!editionId || !/^[a-zA-Z0-9_-]{1,128}$/.test(editionId)) return;
    // Attribution must never block the original prompt operation.
    void httpsCallable(getFunctions(this.app, 'us-central1'), 'recordWeeklyEmailAction')({ editionId, promptId, action }).catch(() => {});
  }

  private ensureApp(): FirebaseApp {
    if (getApps().length) {
      return getApp();
    }

    return initializeApp(environment.firebase);
  }
}
