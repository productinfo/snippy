<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'

const props = defineProps({ file: { type: Object, required: true }, open: Boolean })
const emit = defineEmits(['change'])
const pending = ref(false)
const message = ref('')
const needsLogin = ref(false)
const endpoint = '/files/' + props.file.id + '/share-link'
const url = computed(() => location.origin + '/s/' + props.file.share_token)
let channel
let revision = 0
let mounted = true
let refreshPending = false

function checkResponse(response) {
    needsLogin.value = response.status === 401
    if (!response.ok) throw new Error()
}

async function refresh() {
    if (pending.value) {
        refreshPending = true
        return
    }
    const request = ++revision
    try {
        const response = await fetch(endpoint)
        if (request !== revision) return
        checkResponse(response)
        const file = await response.json()
        if (request === revision && !pending.value) emit('change', file.share_token)
    } catch {
        if (request === revision) message.value = 'Could not refresh the link. Reopen File Actions to retry.'
    }
}

async function changeLink(create) {
    if (pending.value) return
    if (!create && !confirm(`Revoke the unlisted link for "${props.file.filename}"?`)) return
    ++revision
    pending.value = true
    message.value = ''
    try {
        const response = await fetch(endpoint, create ? { method: 'PUT' } : {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ share_token: props.file.share_token })
        })
        if (!create && response.status === 409) {
            message.value = 'The link changed. Check the current link before revoking it.'
            refreshPending = true
            return
        }
        checkResponse(response)
        emit('change', create ? (await response.json()).share_token : null)
        channel?.postMessage('changed')
    } catch {
        message.value = `Could not ${create ? 'create' : 'revoke'} the link. Try again.`
    } finally {
        pending.value = false
        if (!mounted) channel?.close()
        else if (refreshPending) {
            refreshPending = false
            refresh()
        }
    }
}

async function copyLink() {
    try {
        await navigator.clipboard.writeText(url.value)
        message.value = 'Link copied.'
    } catch {
        window.prompt('Copy the unlisted link', url.value)
    }
}

onMounted(() => {
    if ('BroadcastChannel' in window) {
        channel = new BroadcastChannel('snippy-file-' + props.file.id)
        channel.onmessage = refresh
    }
    if (props.open) refresh()
})
watch(() => props.open, open => {
    if (open && !pending.value) {
        message.value = ''
        refresh()
    }
})
onUnmounted(() => {
    mounted = false
    ++revision
    if (!pending.value) channel?.close()
})
</script>

<template>
    <template v-if="file.share_token">
        <a :href="url" target="_blank" rel="noreferrer">Open unlisted link</a>
        <button @click="copyLink">Copy link</button>
        <button @click="changeLink(false)" :disabled="pending">Revoke link</button>
    </template>
    <button v-else @click="changeLink(true)" :disabled="pending">Create unlisted link</button>
    <small v-if="needsLogin" role="status"><a href="/" target="_blank" rel="noopener">Sign in</a> to manage this link.</small>
    <small v-else-if="message" role="status">{{ message }}</small>
</template>
