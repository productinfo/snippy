<script setup>
import { computed, ref, inject, watch, onMounted, onUnmounted } from 'vue'
import Header from './Header.vue'
import Grid from './Grid.vue'
import Sidebar from './Sidebar.vue'
import CodeEditor from './CodeEditor.vue'
import SingleLineInput from './SingleLineInput.vue'
import Modal from './Modal.vue'
import FileHistory from './FileHistory.vue'
import BinaryFilePreview from './BinaryFilePreview.vue'
import FileShareLink from './FileShareLink.vue'
import { useStore } from '../store'
import { useRouter, useRoute } from 'vue-router'
import createConfirm from '../createConfirm'

const store = useStore()
const router = useRouter()
const route = useRoute()
const loading = inject('loading')

const snippet = ref(null)
const activeFile = ref(null)
const savedFilePath = computed(() => {
    const file = activeFile.value
    const filenamePath = file.savedFilename.split('/').map(encodeURIComponent).join('/')
    return `${snippet.value.id}/${filenamePath}?fileId=${file.id}`
})
const saving = ref(false)
const headerInputRef = ref(null)
const showFileActions = ref(false)
const showSnippetActions = ref(false)
const fileHistoryModalData = ref(null)
const showFileHistoryModal = ref(false)
const binaryFileUploadInput = ref(null)

const lineEndingOptions = ['LF', 'CRLF']

function detectLineEnding(code) {
    if(typeof code !== 'string' || code.length === 0) {
        return 'LF'
    }
    if(code.includes('\r\n') || code.includes('\r')) {
        return 'CRLF'
    }
    return 'LF'
}

function normalizeFile(file) {
    const savedFile = { ...file, id: file.id ?? null, savedFilename: file.filename, savedLanguage: file.language }
    if(file.language === 'binary') {
        return savedFile
    }

    const existingLineEnding = typeof file.lineEnding === 'string' ? file.lineEnding.toUpperCase() : null

    return {
        ...savedFile,
        lineEnding: existingLineEnding && lineEndingOptions.includes(existingLineEnding)
            ? existingLineEnding
            : detectLineEnding(file.code ?? '')
    }
}

function normalizeFiles(files) {
    return (files ?? []).map(file => normalizeFile(file))
}

function triggerBinaryFileUpload() {
    if(!snippet.value?.id) {
        alert('Save the snippet before adding binary files')
        return
    }
    binaryFileUploadInput.value && binaryFileUploadInput.value.click()
}

async function uploadBinaryFiles(e) {
    const files = Array.from(e.target.files)
    if(files.length === 0) return
    const form = new FormData()
    for(const f of files) form.append('binaryFiles', f)
    await fetch(`/snippets/${snippet.value.id}/binary-files`, { method: 'POST', body: form })
    // Refresh snippet to include new binary entries
    await loadSnippet()
    e.target.value = ''
}

const languages = [
    {
        label: 'JavaScript',
        value: 'javascript',
        extension: 'js'
    },
    {
        label: 'TypeScript',
        value: 'typescript',
        extension: 'ts'
    },
    {
        label: 'JSON',
        value: 'json',
        extension: 'json'
    },
    {
        label: 'CSS',
        value: 'css',
        extension: 'css'
    },
    {
        label: 'SCSS',
        value: 'scss',
        extension: 'scss'
    },
    {
        label: 'HTML',
        value: 'html',
        extension: 'html'
    },
    {
        label: 'Python',
        value: 'python',
        extension: 'py'
    },
    {
        label: 'YAML',
        value: 'yaml',
        extension: 'yml'
    },
    {
        label: 'SQL',
        value: 'sql',
        extension: 'sql'
    },
    {
        label: 'Text',
        value: 'text',
        extension: 'txt'
    },
    {
        label: 'Editor Config',
        value: 'editorconfig',
        extension: 'editorconfig'
    },
    {
        label: 'Git Ignore',
        value: 'gitignore',
        extension: 'gitignore'
    },
    {
        label: 'Markdown',
        value: 'markdown',
        extension: 'md'
    },
    {
        label: 'PowerShell',
        value: 'powershell',
        extension: 'ps1'
    },
    {
        label: 'Shell Script',
        value: 'shell',
        extension: 'sh'
    }
].sort((a, b) => a.label.localeCompare(b.label))

const languageExtensions = languages.reduce((prev, curr) => {
    prev[curr.value] = curr.extension
    return prev
}, {})

const sampleSnippetFiles = [
    {
        filename: 'main.js',
        language: 'javascript',
        code: '// Type your code here',
        lineEnding: 'LF'
    }
]

function changeLanguage(e) {
    activeFile.value.language = e.target.value
    const existingExtension = '.' + activeFile.value.filename.split('.').pop()
    const newExtension = `.${languageExtensions[activeFile.value.language]}`
    activeFile.value.filename = activeFile.value.filename.replace(existingExtension, newExtension)
}

function getFilenameAndLanguage(filename, languageHint) {
    const filenameHasExtensionLanguage = languages.find(language => filename.endsWith('.' + language.extension))

    if(filenameHasExtensionLanguage) {
        return [filename, filenameHasExtensionLanguage.value]
    }

    const languageHintLanguage = languages.find(language => language.value === languageHint)

    return [filename + '.' + languageHintLanguage.extension, languageHint]
}

function addFile() {
    const newFilename = prompt('Enter filename:')
    if(newFilename) {
        const [ filename, language ] = getFilenameAndLanguage(newFilename, 'javascript')
        const fileWithSameFilenameAlreadyExists = snippet.value.files.some(file => file.filename === filename)
        if(fileWithSameFilenameAlreadyExists) {
            alert('Filename already exists')
            hideFileActions()
            return
        }
        const newFile = {
            id: null,
            filename,
            language,
            code: '',
            lineEnding: 'LF'
        }
        snippet.value.files.push(newFile)
        snippet.value.files.sort((a, b) => a.filename.localeCompare(b.filename))
        activeFile.value = newFile
    }
}

async function save() {
    if (saving.value) return
    if(snippet.value.title === '') {
        alert('Title required')
        return
    }
    saving.value = true
    const loader = loading.show()
    try {
        if(!route.params.id) {
            const addedSnippet = await store.addSnippet(snippet.value)
            router.push({ name: 'View Snippet', params: { id: addedSnippet.id } })
        } else {
            await store.updateSnippet(snippet.value)
        }
    } catch (error) {
        alert(error.message)
    } finally {
        saving.value = false
        loader.hide()
    }
}

function setSnippet(snippetValue) {
    const processedSnippet = {
        ...snippetValue,
        files: normalizeFiles(snippetValue.files)
    }
    snippet.value = processedSnippet
    activeFile.value = snippet.value.files[0]
    if(headerInputRef.value) {
        headerInputRef.value.$el.innerHTML = snippet.value.title
    }
}

async function loadSnippet() {
    if(!route.params.id) {
        setSnippet({
            title: '',
            files: sampleSnippetFiles
        })
        document.title = 'Add Snippet - Snippy'
        return
    }
    const loader = loading.show()
    const response = await fetch(`/snippets/${route.params.id}`)
    setSnippet(await response.json())
    document.title = snippet.value.title + ' - Snippy'
    loader.hide()
}

class SnippetActions {
    static share() {
        window.open(document.location.origin + `/snippet/${snippet.value.id}`)
    }

    static async download() {
        const JSZip = (await import('jszip')).default

        const zip = new JSZip()

        for(const file of snippet.value.files) {
            zip.file(file.filename, file.code)
        }

        const a = document.createElement('a')
        a.href = URL.createObjectURL(await zip.generateAsync({ type: 'blob' }))
        a.download = snippet.value.title
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
    }
}


class FileActions {
    static showFileHistory() {
        fileHistoryModalData.value = {
            snippetId: snippet.value.id,
            filename: activeFile.value.savedFilename ?? activeFile.value.filename,
            fileContent: activeFile.value.code,
        }
        showFileHistoryModal.value = true
        hideFileActions()
    }

    static downloadActiveFile() {
        const a = document.createElement('a')
        if(activeFile.value.language === 'binary') {
            a.href = activeFile.value.url
        } else {
            a.href = URL.createObjectURL(new Blob([activeFile.value.code], { type: 'plain/text' }))
        }
        a.download = activeFile.value.filename
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
    }

    static renameActiveFile() {
        if(activeFile.value.language === 'binary') {
            alert('Cannot rename uploaded binary file (upload a new file with desired name)')
            hideFileActions()
            return
        }
        const newFilename = prompt('Enter new filename', activeFile.value.filename)
        if(!newFilename) {
            if(newFilename === '') {
                alert('Filename cannot be empty')
            }
            hideFileActions()
            return
        }
        const [ filename, language ] = getFilenameAndLanguage(newFilename, activeFile.value.language)
        const fileWithSameFilenameAlreadyExists = snippet.value.files.some(file => file.filename !== activeFile.value.filename && file.filename === filename)
        if(fileWithSameFilenameAlreadyExists) {
            alert('Filename already exists')
            hideFileActions()
            return
        }
        activeFile.value.filename = filename
        activeFile.value.language = language
        hideFileActions()
    }

    static async deleteActiveFile() {
        if(snippet.value.files.length === 1) {
            alert('Unable to delete as there\'s only one file in your snippet')
            hideFileActions()
            return
        }

        if(!await createConfirm('Delete file?')) {
            return
        }

        if(!activeFile.value.id) {
            snippet.value.files = snippet.value.files.filter(file => file !== activeFile.value)
            activeFile.value = snippet.value.files[0]
            return
        }

        const loader = loading.show()
        await fetch(`/snippets/${snippet.value.id}/${encodeURIComponent(activeFile.value.savedFilename)}?fileId=${activeFile.value.id}`, {
            method: 'DELETE'
        })
        loader.hide()
        loadSnippet()
    }
}

function hideSnippetActions() {
    showSnippetActions.value = false
}

function hideFileActions() {
    showFileActions.value = false
}

function clickedOutside(event) {
    if (!event.target.closest('.snippet-actions')) hideSnippetActions()
    if (!event.target.closest('.file-actions')) hideFileActions()
}

function saveOnCtrlSEventHandler(e) {
    if(e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        save()
    }
}

watch(() => route.params.id, loadSnippet)
watch(headerInputRef, () => {
    headerInputRef.value.$el.innerHTML = snippet.value.title
})

watch(activeFile, (file) => {
    hideFileActions()
    if(file && file.language !== 'binary' && !file.lineEnding) {
        file.lineEnding = detectLineEnding(file.code ?? '')
    }
})

onMounted(() => {
    loadSnippet()
    window.addEventListener('keydown', saveOnCtrlSEventHandler)
    window.addEventListener('click', clickedOutside)
})

onUnmounted(() => {
    window.removeEventListener('keydown', saveOnCtrlSEventHandler)
    window.removeEventListener('click', clickedOutside)
})
</script>

<template>
    <Grid class="snippet-editor" v-if="snippet && activeFile">
        <Header class="editor-header">
            <SingleLineInput @input="snippet.title = $event" :ref="element => headerInputRef = element" />
            <div class="toolbar">
                <template v-if="snippet.id">
                    <div class="snippet-actions" style="position: relative;">
                        <button @click="showSnippetActions = !showSnippetActions">Snippet Actions</button>
                        <div style="position: absolute; z-index: 1; width: 7rem; top: 32px; background: #36af8d; padding: 0.3rem; left: -5px;" v-show="showSnippetActions">
                            <div>
                                <button @click="store.setSharing(snippet, !snippet.shared)" :disabled="snippet.changingSharing" style="width: 100%">
                                    <template v-if="snippet.shared">Disable Sharing</template>
                                    <template v-else>Enable Sharing</template>
                                </button>
                            </div>
                            <div style="margin-top: 0.2rem;">
                                <button @click="SnippetActions.share" :disabled="!snippet.shared" style="width: 100%">Share</button>
                            </div>
                            <div style="margin-top: 0.2rem;">
                                <button @click="SnippetActions.download" style="width: 100%">Download</button>
                            </div>
                        </div>
                    </div>
                </template>
                <div class="file-actions" @keydown.esc.stop="hideFileActions(); $refs.fileActionsButton.focus()">
                    <button ref="fileActionsButton" :aria-expanded="showFileActions" @click="showFileActions = !showFileActions">File Actions</button>
                    <div class="file-menu" v-show="showFileActions">
                        <template v-if="activeFile.id">
                            <a v-if="activeFile.savedLanguage === 'markdown'" :href="`/preview/${savedFilePath}`" target="_blank" rel="noopener">Preview saved file</a>
                            <small v-else-if="activeFile.language === 'markdown'">Save the snippet to preview its Markdown.</small>
                            <a v-if="snippet.shared" :href="`/snippet/${savedFilePath}`" target="_blank" rel="noopener">Open public file</a>
                            <FileShareLink :key="activeFile.id" :file="activeFile" :open="showFileActions" @change="activeFile.share_token = $event" />
                        </template>
                        <small v-else>Save the snippet to share this file{{ activeFile.language === 'markdown' ? ' or preview its Markdown' : '' }}.</small>
                        <button v-if="snippet.id" class="history-action" @click="FileActions.showFileHistory">History</button>
                        <button @click="FileActions.downloadActiveFile">Download</button>
                        <button @click="FileActions.renameActiveFile">Rename</button>
                        <button @click="FileActions.deleteActiveFile">Delete</button>
                    </div>
                </div>
                <select class="ml-1rem" @change="changeLanguage" v-if="activeFile.language !== 'binary'">
                    <option :value="language.value" v-for="language in languages" :selected="language.value === activeFile.language">{{ language.label }}</option>
                </select>
                <select
                    class="ml-1rem"
                    v-if="activeFile.language !== 'binary'"
                    v-model="activeFile.lineEnding"
                    aria-label="Line endings"
                >
                    <option :value="option" v-for="option in lineEndingOptions">{{ option }}</option>
                </select>
                <button class="ml-1rem" :disabled="saving" @click="save()">Save Snippet</button>
            </div>
        </Header>
        <div class="grid grid-layout-2">
            <Sidebar :files="snippet.files" v-model:activeFile="activeFile" @addfile="addFile" @addbinaryfile="triggerBinaryFileUpload" />
            <input type="file" multiple style="display:none;" :ref="el => binaryFileUploadInput = el" @change="uploadBinaryFiles" />
            <template v-if="activeFile.language === 'binary'">
                <BinaryFilePreview :binaryFile="activeFile" />
            </template>
            <template v-else>
                <CodeEditor
                    v-model="activeFile.code"
                    v-model:lineEnding="activeFile.lineEnding"
                    :language="activeFile.language"
                    :key="route.path + '-' + route.params.id + '-' + activeFile.filename"
                ></CodeEditor>
            </template>
        </div>
        <Modal width="1200px" @close="showFileHistoryModal = false" v-if="showFileHistoryModal">
            <FileHistory
                :snippet-id="fileHistoryModalData.snippetId"
                :filename="fileHistoryModalData.filename"
                :file-content="fileHistoryModalData.fileContent"
            />
        </Modal>
    </Grid>
</template>

<style scoped>
.snippet-editor { grid-template-columns: minmax(0, 1fr); }
.editor-header { flex-wrap: wrap; align-items: center; gap: 0.6rem 1rem; }
.editor-header h2 { min-width: 10rem; }
.toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 0.4rem; }
.toolbar .ml-1rem { margin-left: 0; }
.file-actions { position: relative; }
.file-menu {
    position: absolute;
    z-index: 2;
    top: calc(100% + 0.2rem);
    left: 0;
    width: 9.5rem;
    max-height: 60vh;
    overflow-y: auto;
    display: grid;
    gap: 0.25rem;
    padding: 0.4rem;
    color: #102d26;
    background: #36af8d;
}
.history-action { margin-top: 0.4rem; }
.file-menu :deep(small a) { color: inherit; padding: 0.3rem; }
.file-menu > :deep(:is(a, button)) {
    padding: 0.4rem 0.5rem;
    border: 1px solid #767676;
    border-radius: 0.2rem;
    background: ButtonFace;
    color: ButtonText;
    font: 0.875rem/1.25 'Segoe UI', sans-serif;
    text-align: center;
    text-decoration: none;
}
.file-menu > :deep(:is(a, button:enabled):hover) { background: color-mix(in srgb, ButtonFace 94%, ButtonText); }
.file-menu > :deep(:is(a, button:enabled):active) { background: color-mix(in srgb, ButtonFace 84%, ButtonText); }
.file-menu > :deep(button:disabled) { color: GrayText; }
.toolbar :deep(:focus-visible) { outline: 2px solid #153d32; outline-offset: 1px; }
@media (max-width: 40rem) {
    .toolbar { position: relative; }
    .file-actions { position: static; }
    .file-menu { left: auto; }
}
</style>
